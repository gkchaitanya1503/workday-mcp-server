#!/usr/bin/env node
/**
 * Workday MCP Server — Codespace Edition
 *
 * Runs on GitHub Codespace (port 3000, set to Public).
 * Teammates need NOTHING installed locally — just a browser and Claude Desktop.
 *
 * Routes:
 *   GET  /setup              Teammate onboarding: auth button → config snippet
 *   GET  /oauth/login        Starts PKCE flow (also used by mcp-server.mjs relay)
 *   GET  /callback           OAuth redirect handler
 *   GET  /session/:key       Token relay for local stdio mcp-server.mjs
 *   POST /mcp                MCP Streamable HTTP transport (teammates connect here)
 *   GET  /mcp                MCP SSE stream for active sessions
 *   DELETE /mcp              Close MCP session
 *   GET  /health             Health check
 *
 * Start: node server.mjs
 * Config: .env file (same as poc.js)
 */

import 'dotenv/config';
import express                          from 'express';
import axios                            from 'axios';
import { readFileSync, writeFileSync, existsSync } from 'fs';
import { randomBytes, createHash }      from 'crypto';
import { McpServer }                    from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z }                            from 'zod';

// ─── Config ───────────────────────────────────────────────────────────────────

const {
  WORKDAY_TENANT_ID,
  WORKDAY_BASE_URL,
  WORKDAY_TOKEN_URL,
  WORKDAY_CLIENT_ID,
  WORKDAY_AUTH_URL,
  CODESPACE_NAME,
  GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN,
} = process.env;

const PORT = parseInt(process.env.PORT ?? '3000', 10);

const missing = ['WORKDAY_TENANT_ID', 'WORKDAY_BASE_URL', 'WORKDAY_CLIENT_ID']
  .filter(k => !process.env[k]);
if (missing.length) {
  process.stderr.write(`[server] Missing .env values: ${missing.join(', ')}\n`);
  process.exit(1);
}

function getServerUrl() {
  if (CODESPACE_NAME && GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN) {
    return `https://${CODESPACE_NAME}-${PORT}.${GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN}`;
  }
  return process.env.SERVER_URL ?? `http://localhost:${PORT}`;
}

const SERVER_URL    = getServerUrl();
const REDIRECT_URI  = `${SERVER_URL}/callback`;
const AUTH_BASE     = WORKDAY_AUTH_URL ?? `${WORKDAY_BASE_URL}/ccx/oauth2/${WORKDAY_TENANT_ID}/authorize`;
const TOKEN_URL     = WORKDAY_TOKEN_URL ?? `${WORKDAY_BASE_URL}/ccx/oauth2/${WORKDAY_TENANT_ID}/token`;
const SCOPES        = 'openid profile Staffing Time Off and Leave Core Compensation Advanced Compensation Benefits Tenant Non-Configurable';

// API base URLs
const BASE              = `${WORKDAY_BASE_URL}/ccx/api/v1/${WORKDAY_TENANT_ID}`;
const BASE_ABSENCE      = `${WORKDAY_BASE_URL}/ccx/api/absenceManagement/v4/${WORKDAY_TENANT_ID}`;
const BASE_BP           = `${WORKDAY_BASE_URL}/ccx/api/businessProcess/v1/${WORKDAY_TENANT_ID}`;
const BASE_STAFFING     = `${WORKDAY_BASE_URL}/ccx/api/staffing/v7/${WORKDAY_TENANT_ID}`;
const BASE_COMMON       = `${WORKDAY_BASE_URL}/ccx/api/common/v1/${WORKDAY_TENANT_ID}`;
const BASE_COMPENSATION = `${WORKDAY_BASE_URL}/ccx/api/compensation/v3/${WORKDAY_TENANT_ID}`;
const BASE_BENEFITS     = `${WORKDAY_BASE_URL}/ccx/api/benefitEnrollmentEventOfferings/v1/${WORKDAY_TENANT_ID}`;
const BASE_PAYROLL      = `${WORKDAY_BASE_URL}/ccx/api/payroll/v2/${WORKDAY_TENANT_ID}`;

// ─── PKCE helpers ─────────────────────────────────────────────────────────────

const b64url = buf => buf.toString('base64').replace(/\+/g,'-').replace(/\//g,'_').replace(/=/g,'');
const genVerifier   = () => b64url(randomBytes(32));
const genChallenge  = v  => b64url(createHash('sha256').update(v).digest());

// ─── Per-session state ────────────────────────────────────────────────────────

function createCtx(token) { return { token, workerId: null }; }

function handleAxiosError(e, ctx) {
  if (e.response?.status === 401) { ctx.token = null; ctx.workerId = null; }
  return { ok: false, status: e.response?.status, error: e.response?.data ?? e.message };
}

async function wd(path, base = BASE, ctx) {
  if (!ctx.token) return { ok: false, status: 401, error: 'Token missing or expired. Re-authenticate via /setup.' };
  const url = `${base}${path}`;
  process.stderr.write(`[workday] GET ${url}\n`);
  try {
    const r = await axios.get(url, { headers: { Authorization: `Bearer ${ctx.token}`, 'Content-Type': 'application/json' } });
    process.stderr.write(`[workday] → ${r.status}\n`);
    return { ok: true, status: r.status, data: r.data };
  } catch (e) {
    process.stderr.write(`[workday] → ERROR ${e.response?.status}: ${JSON.stringify(e.response?.data)}\n`);
    return handleAxiosError(e, ctx);
  }
}

async function wdPost(path, body, base = BASE, ctx) {
  if (!ctx.token) return { ok: false, status: 401, error: 'Token missing or expired. Re-authenticate via /setup.' };
  const url = `${base}${path}`;
  process.stderr.write(`[workday] POST ${url}\n`);
  try {
    const r = await axios.post(url, body, { headers: { Authorization: `Bearer ${ctx.token}`, 'Content-Type': 'application/json' } });
    process.stderr.write(`[workday] → ${r.status}\n`);
    return { ok: true, status: r.status, data: r.data };
  } catch (e) {
    process.stderr.write(`[workday] → ERROR ${e.response?.status}: ${JSON.stringify(e.response?.data)}\n`);
    return handleAxiosError(e, ctx);
  }
}

async function wdPut(path, body, base = BASE, ctx) {
  if (!ctx.token) return { ok: false, status: 401, error: 'Token missing or expired. Re-authenticate via /setup.' };
  const url = `${base}${path}`;
  process.stderr.write(`[workday] PUT ${url}\n`);
  try {
    const r = await axios.put(url, body, { headers: { Authorization: `Bearer ${ctx.token}`, 'Content-Type': 'application/json' } });
    process.stderr.write(`[workday] → ${r.status}\n`);
    return { ok: true, status: r.status, data: r.data };
  } catch (e) {
    process.stderr.write(`[workday] → ERROR ${e.response?.status}: ${JSON.stringify(e.response?.data)}\n`);
    return handleAxiosError(e, ctx);
  }
}

async function wdSoap(soapService, soapVersion, xml, ctx) {
  if (!ctx.token) return { ok: false, error: 'Token missing or expired.' };
  const url = `${WORKDAY_BASE_URL}/ccx/service/${WORKDAY_TENANT_ID}/${soapService}/${soapVersion}`;
  process.stderr.write(`[workday] SOAP POST ${url}\n`);
  try {
    const r = await axios.post(url, xml, {
      headers: {
        Authorization:  `Bearer ${ctx.token}`,
        'Content-Type': 'text/xml; charset=utf-8',
        SOAPAction:     `urn:com.workday/bsvc/${soapService}`,
      },
    });
    process.stderr.write(`[workday] → ${r.status}\n`);
    return { ok: true, status: r.status, data: r.data };
  } catch (e) {
    process.stderr.write(`[workday] → ERROR ${e.response?.status}: ${e.response?.data}\n`);
    return { ok: false, status: e.response?.status, error: e.response?.data ?? e.message };
  }
}

async function getMyId(ctx) {
  if (ctx.workerId) return ctx.workerId;
  const r = await wd('/workers/me', BASE, ctx);
  if (r.ok && r.data?.id) ctx.workerId = r.data.id;
  return ctx.workerId;
}

function toText(result) {
  if (!result.ok && result.status === 401)
    return [{ type: 'text', text: 'Your Workday token has expired. Please visit the setup page to re-authenticate and get a new config snippet.' }];
  return [{
    type: 'text',
    text: result.ok
      ? JSON.stringify(result.data, null, 2)
      : `Error ${result.status}: ${JSON.stringify(result.error, null, 2)}`,
  }];
}

// ─── SOAP Get_Workers helper + XML parsers + formatters ──────────────────────
// Ported from mcp-server.mjs so Codespace server has full feature parity.

async function wdGetWorkers(wid, inclusions = {}, ctx) {
  const inc = {
    personalInfo: false, employmentInfo: false, compensation: false,
    organizations: false, benefitEnrollments: false, benefitEligibility: false,
    relatedPersons: false, managementChain: false, roles: false,
    ...inclusions,
  };
  const xml = `<?xml version="1.0" encoding="UTF-8" standalone="no"?>
<env:Envelope xmlns:env="http://schemas.xmlsoap.org/soap/envelope/">
  <env:Body>
    <wd:Get_Workers_Request xmlns:wd="urn:com.workday/bsvc" wd:version="v44.0">
      <wd:Request_References>
        <wd:Worker_Reference><wd:ID wd:type="WID">${wid}</wd:ID></wd:Worker_Reference>
      </wd:Request_References>
      <wd:Response_Group>
        <wd:Include_Reference>true</wd:Include_Reference>
        <wd:Include_Personal_Information>${inc.personalInfo}</wd:Include_Personal_Information>
        <wd:Include_Employment_Information>${inc.employmentInfo}</wd:Include_Employment_Information>
        <wd:Include_Compensation>${inc.compensation}</wd:Include_Compensation>
        <wd:Include_Organizations>${inc.organizations}</wd:Include_Organizations>
        <wd:Include_Benefit_Enrollments>${inc.benefitEnrollments}</wd:Include_Benefit_Enrollments>
        <wd:Include_Benefit_Eligibility>${inc.benefitEligibility}</wd:Include_Benefit_Eligibility>
        <wd:Include_Related_Persons>${inc.relatedPersons}</wd:Include_Related_Persons>
        <wd:Include_Management_Chain_Data>${inc.managementChain}</wd:Include_Management_Chain_Data>
        <wd:Include_Roles>${inc.roles}</wd:Include_Roles>
      </wd:Response_Group>
    </wd:Get_Workers_Request>
  </env:Body>
</env:Envelope>`;
  const r = await wdSoap('Human_Resources', 'v44.0', xml, ctx);
  if (!r.ok) throw new Error(`Get_Workers failed: ${JSON.stringify(r.error)}`);
  return r.data;
}

function xmlAll(tag, src) {
  return [...src.matchAll(new RegExp(`<wd:${tag}>(.*?)</wd:${tag}>`, 'gs'))].map(m => m[1].trim());
}
function xmlFirst(tag, src) { return xmlAll(tag, src)[0] ?? null; }
function xmlIds(src) {
  const out = {};
  for (const [, type, val] of src.matchAll(/<wd:ID wd:type="([^"]+)">([^<]+)<\/wd:ID>/g)) out[type] = val;
  return out;
}
function xmlDescriptor(refTag, src) {
  const m = src.match(new RegExp(`<wd:${refTag}[^>]*wd:Descriptor="([^"]+)"`, 's'));
  return m ? m[1] : null;
}
function friendly(id, descriptor) {
  const decoded = (id ?? '').replace(/&amp;/g,'&').replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&quot;/g,'"');
  if (!decoded || /[-]\d+[-]\d+/.test(decoded) || /^[0-9a-f]{32,}$/.test(decoded)) return descriptor ?? decoded ?? null;
  return decoded;
}
function dec(str) {
  if (!str) return str;
  return str.replace(/&amp;/g,'&').replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&quot;/g,'"');
}
function tenureStr(hireDate) {
  if (!hireDate) return null;
  const yrs = (Date.now() - new Date(hireDate).getTime()) / (1000 * 60 * 60 * 24 * 365.25);
  const y = Math.floor(yrs), m = Math.floor((yrs - y) * 12);
  return y > 0 ? `${y} yr${y !== 1 ? 's' : ''}${m > 0 ? ` ${m} mo` : ''}` : `${m} mo`;
}
function fmtMoney(amount) {
  if (!amount) return null;
  return `$${Number(amount).toLocaleString('en-US')}`;
}
function parseBenefits(xml) {
  const healthCare = [];
  for (const block of xmlAll('Health_Care_Period_Data', xml)) {
    for (const cov of xmlAll('Health_Care_Coverage_Data', block)) {
      const ids = xmlIds(cov);
      healthCare.push({ type: friendly(ids['Benefit_Coverage_Type_ID'], xmlDescriptor('Benefit_Coverage_Type_Reference', cov)), coverageTarget: ids['Health_Care_Coverage_Target_ID'] ?? null, provider: xmlFirst('Benefit_Provider_Name', cov), since: xmlFirst('Coverage_Begin_Date', cov) });
    }
  }
  const hsaBlock = xmlFirst('Health_Savings_Account_Period_Data', xml);
  const hsa = hsaBlock ? { planName: dec(xmlDescriptor('Health_Savings_Account_Plan_Reference', hsaBlock) ?? xmlIds(hsaBlock)['Health_Savings_Account_Plan_ID']), annualContribution: xmlFirst('Annual_Contribution_Amount', hsaBlock), goal: xmlAll('Goal_Amount', hsaBlock)[0] ?? null, provider: xmlFirst('Benefit_Provider_Name', hsaBlock) } : null;
  const fsaBlock = xmlFirst('Spending_Account_Period_Data', xml);
  const fsa = fsaBlock ? { planName: dec(xmlDescriptor('Spending_Account_Plan_Reference', fsaBlock) ?? xmlIds(fsaBlock)['Spending_Account_Plan_ID']), annualContribution: xmlFirst('Annual_Contribution_Amount', fsaBlock), coverageType: friendly(xmlIds(fsaBlock)['Benefit_Coverage_Type_ID'], xmlDescriptor('Benefit_Coverage_Type_Reference', fsaBlock)) } : null;
  const insurance = [];
  for (const block of xmlAll('Insurance_Period_Data', xml)) {
    for (const cov of xmlAll('Insurance_Coverage_Data', block)) {
      const ids = xmlIds(cov);
      insurance.push({ planName: dec(friendly(ids['Insurance_Coverage_Plan_ID'], xmlDescriptor('Benefit_Plan_Reference', cov) ?? xmlDescriptor('Insurance_Coverage_Plan_Reference', cov))), coverageType: friendly(ids['Benefit_Coverage_Type_ID'], xmlDescriptor('Benefit_Coverage_Type_Reference', cov)), target: ids['Insurance_Coverage_Target_ID'] ?? null, volume: xmlFirst('Volume', cov) });
    }
  }
  const retirement = [];
  for (const block of xmlAll('Retirement_Savings_Period_Data', xml)) {
    for (const cov of xmlAll('Retirement_Savings_Coverage_Data', block)) {
      const ids = xmlIds(cov);
      retirement.push({ planName: dec(friendly(ids['Defined_Contribution_Plan_ID'], xmlDescriptor('Defined_Contribution_Plan_Reference', cov))), provider: xmlFirst('Benefit_Provider_Name', cov), contributionPct: xmlFirst('Election_Percentage', cov), annualAmount: xmlFirst('Annual_Contribution_Amount', cov) });
    }
  }
  const additional = [];
  for (const block of xmlAll('Additional_Benefits_Period_Data', xml)) {
    for (const cov of xmlAll('Additional_Benefits_Coverage_Data', block)) {
      const ids = xmlIds(cov);
      additional.push({ planName: dec(friendly(ids['Additional_Benefits_Plan_ID'], xmlDescriptor('Additional_Benefits_Plan_Reference', cov))), coverageType: friendly(ids['Benefit_Coverage_Type_ID'], xmlDescriptor('Benefit_Coverage_Type_Reference', cov)), provider: xmlFirst('Benefit_Provider_Name', cov) });
    }
  }
  const seen = new Set(), dependents = [];
  for (const dep of xmlAll('Related_Person_Data', xml)) {
    const fn = xmlFirst('First_Name', dep), ln = xmlFirst('Last_Name', dep), dob = xmlFirst('Birth_Date', dep), ids = xmlIds(dep), key = `${fn}|${ln}`;
    if (!seen.has(key)) { seen.add(key); dependents.push({ firstName: fn, lastName: ln, dob, relationship: ids['Related_Person_Relationship_ID'] ?? null }); }
  }
  return { healthCare, hsa, fsa, insurance, retirement, additional, dependents };
}
function parseCompensation(xml) {
  const compBlock = xmlFirst('Compensation_Data', xml) ?? xml;
  const salaryBlock = xmlFirst('Salary_and_Hourly_Data', compBlock) ?? compBlock;
  return { effectiveDate: xmlFirst('Compensation_Effective_Date', compBlock), amount: xmlFirst('Amount', salaryBlock), currency: xmlIds(salaryBlock)['Currency_ID'], frequency: xmlIds(salaryBlock)['Frequency_ID'], grade: xmlIds(compBlock)['Compensation_Grade_ID'], gradeProfile: xmlIds(compBlock)['Compensation_Grade_Profile_ID'], package: xmlIds(compBlock)['Compensation_Package_ID'] };
}
function parseEmployment(xml) {
  const empBlock = xmlFirst('Employment_Data', xml) ?? xml;
  const jobBlock = xmlFirst('Worker_Job_Data', empBlock) ?? empBlock;
  const siteBlock = xmlFirst('Business_Site_Summary_Data', jobBlock);
  return { hireDate: xmlFirst('Hire_Date', empBlock) ?? xmlFirst('Original_Hire_Date', empBlock), continuousServiceDate: xmlFirst('Continuous_Service_Date', empBlock), jobTitle: xmlFirst('Business_Title', jobBlock), jobProfile: xmlFirst('Job_Profile_Name', jobBlock), managementLevel: xmlIds(jobBlock)['Management_Level_ID'], employeeType: xmlIds(jobBlock)['Employee_Type_ID'], timeType: xmlIds(jobBlock)['Position_Time_Type_ID'], location: siteBlock ? xmlFirst('Name', siteBlock) : null, employeeId: xmlFirst('Worker_ID', xml) ?? xmlIds(xml)['Employee_ID'] };
}
function formatEmployment(emp) {
  return [`Job Title:    ${emp.jobTitle ?? 'N/A'}`, `Job Profile:  ${emp.jobProfile ?? 'N/A'}`, `Level:        ${(emp.managementLevel ?? '').replace(/_/g,' ')}`, `Type:         ${emp.employeeType ?? 'N/A'} · ${(emp.timeType ?? '').replace(/_/g,'-')}`, `Location:     ${emp.location ?? 'N/A'}`, `Employee ID:  ${emp.employeeId ?? 'N/A'}`, `Hire Date:    ${emp.hireDate ?? 'N/A'}${emp.hireDate ? ` (${tenureStr(emp.hireDate)} at Lyft)` : ''}`, emp.continuousServiceDate !== emp.hireDate && emp.continuousServiceDate ? `Service Date: ${emp.continuousServiceDate}` : null].filter(Boolean).join('\n');
}
function formatCompensation(comp) {
  return [`Base Salary:  ${fmtMoney(comp.amount) ?? 'N/A'} ${comp.currency ?? ''} / ${comp.frequency ?? 'year'}`, `Grade:        ${comp.grade ?? 'N/A'}${comp.gradeProfile ? ` — ${comp.gradeProfile}` : ''}`, `Effective:    ${comp.effectiveDate ?? 'N/A'}`, comp.package ? `Package:      ${comp.package.replace(/_/g,' ')}` : null].filter(Boolean).join('\n');
}
function formatBenefits(b) {
  const s = [];
  if (b.healthCare?.length) { s.push('HEALTH COVERAGE'); b.healthCare.forEach(h => s.push(`  • ${h.type ?? 'Plan'} — ${h.provider} | ${h.coverageTarget} | since ${h.since}`)); }
  if (b.hsa) { s.push('\nHSA'); s.push(`  Plan:         ${b.hsa.planName ?? 'N/A'}`); s.push(`  Annual:       ${fmtMoney(b.hsa.annualContribution)}`); if (b.hsa.goal) s.push(`  Goal:         ${fmtMoney(b.hsa.goal)}`); s.push(`  Provider:     ${b.hsa.provider}`); }
  if (b.fsa) { s.push('\nFSA / SPENDING ACCOUNT'); s.push(`  Plan:         ${b.fsa.planName ?? 'N/A'}`); s.push(`  Annual:       ${fmtMoney(b.fsa.annualContribution)}`); }
  if (b.retirement?.length) { s.push('\nRETIREMENT / 401(k)'); b.retirement.forEach(r => { const pct = r.contributionPct && r.contributionPct !== '0' ? ` | ${r.contributionPct}% contribution` : ' | contribution not set'; s.push(`  • ${r.planName ?? 'Plan'} via ${r.provider}${pct}`); }); }
  if (b.insurance?.length) { s.push('\nINSURANCE'); b.insurance.forEach(i => { s.push(`  • ${i.planName ?? i.coverageType ?? 'Plan'} — ${i.target}${i.volume ? ` | ${fmtMoney(i.volume)} coverage` : ''}`); }); }
  if (b.additional?.length) { s.push('\nADDITIONAL BENEFITS'); b.additional.forEach(a => s.push(`  • ${a.planName}${a.provider ? ` (${a.provider})` : ''}`)); }
  if (b.dependents?.length) { s.push('\nDEPENDENTS ON PLAN'); b.dependents.forEach(d => s.push(`  • ${d.firstName} ${d.lastName}${d.dob ? ` · DOB ${d.dob}` : ''}${d.relationship ? ` · ${d.relationship}` : ''}`)); }
  return s.join('\n');
}
function formatTotalRewards(comp, benefits) {
  const base = parseFloat(comp.amount ?? 0), hsa = parseFloat(benefits.hsa?.annualContribution ?? 0), fsa = parseFloat(benefits.fsa?.annualContribution ?? 0);
  return ['── BASE COMPENSATION ──────────────────────', `Base Salary:        ${fmtMoney(base)} ${comp.currency} / ${comp.frequency}`, `Grade:              ${comp.grade ?? 'N/A'} — ${comp.gradeProfile ?? ''}`, `Effective:          ${comp.effectiveDate ?? 'N/A'}`, '', '── SAVINGS ACCOUNTS ───────────────────────', benefits.hsa ? `HSA Annual:         ${fmtMoney(hsa)} (${benefits.hsa.provider})` : 'HSA: not enrolled', benefits.fsa ? `FSA Annual:         ${fmtMoney(fsa)} (${benefits.fsa.planName})` : null, `Total savings:      ${fmtMoney(hsa + fsa)} / year`, '', '── HEALTH COVERAGE ────────────────────────', ...(benefits.healthCare ?? []).map(h => `  ${h.type} — ${h.provider} (${h.coverageTarget})`), '', '── RETIREMENT ─────────────────────────────', ...(benefits.retirement ?? []).map(r => `  ${r.planName} via ${r.provider} — ${r.contributionPct && r.contributionPct !== '0' ? `${r.contributionPct}% contribution` : 'no contribution on file'}`), '', '── INSURANCE ──────────────────────────────', ...(benefits.insurance ?? []).map(i => `  ${i.planName} — ${i.target} — ${fmtMoney(i.volume)}`), '', '── ADDITIONAL ─────────────────────────────', ...(benefits.additional ?? []).map(a => `  ${a.planName}${a.provider ? ` (${a.provider})` : ''}`), '', 'Note: RSU/equity grants and bonus targets are not included here.', '      Contact Total Rewards for your full package breakdown.'].filter(l => l !== null).join('\n');
}
function formatManagerSnapshot(snapshots) {
  return snapshots.map(s => {
    if (s.error) return `${s.name ?? s.workerId}: Error — ${s.error}`;
    const comp = s.compensation?.amount ? `${fmtMoney(s.compensation.amount)} ${s.compensation.currency} / ${s.compensation.frequency} · ${s.compensation.gradeProfile ?? s.compensation.grade ?? ''}` : 'comp not available';
    return [`▸ ${s.name ?? s.workerId}`, `  Title:       ${s.jobTitle ?? 'N/A'} (${s.jobProfile ?? 'N/A'})`, `  Level:       ${(s.managementLevel ?? '').replace(/_/g,' ')}`, `  Location:    ${s.location ?? 'N/A'}`, `  Tenure:      ${s.hireDate ?? 'N/A'}${s.hireDate ? ` (${tenureStr(s.hireDate)})` : ''}`, `  Comp:        ${comp}`].join('\n');
  }).join('\n\n');
}
function formatInboxWithContext(items) {
  if (!items.length) return 'Your Workday inbox is empty — no pending action items.';
  return items.map((item, i) => {
    const c = item.requesterContext;
    return [[`[${i+1}] ${item.task ?? item.subject ?? 'Inbox item'}`, `  ID:      ${item.id}`, item.overallProcess ? `  Process: ${item.overallProcess}` : null, item.stepType ? `  Step:    ${item.stepType}` : null, item.due ? `  Due:     ${item.due}` : null, c ? `  Who:     ${c.jobTitle ?? 'N/A'} · ${c.jobProfile ?? ''} · ${c.location ?? ''} · ${c.hireDate ? tenureStr(c.hireDate)+' tenure' : ''}` : null].filter(Boolean).join('\n')];
  }).join('\n\n');
}

// ─── Tool registration ────────────────────────────────────────────────────────

function registerTools(server, ctx) {

  server.tool('get_my_profile',
    'Get your Workday profile: name, title, email, phone, location, years of service, supervisory org, and manager status.',
    {},
    async () => ({ content: toText(await wd('/workers/me', BASE, ctx)) }));

  server.tool('get_my_manager',
    'Get your manager and supervisory organization hierarchy.',
    {},
    async () => ({ content: toText(await wd('/workers/me?expand=managers,supervisoryOrganizations', BASE, ctx)) }));

  server.tool('get_my_job_profile',
    'Get your job profile: job level, family, grade, management level, and position details.',
    {},
    async () => ({ content: toText(await wd('/workers/me?expand=jobProfile', BASE, ctx)) }));

  server.tool('get_my_direct_reports',
    'Get employees who report directly to you. Returns empty list if you are not a manager.',
    {},
    async () => ({ content: toText(await wd('/workers/me/directReports?limit=50', BASE, ctx)) }));

  server.tool('get_my_full_summary',
    'Get a comprehensive summary in one call: profile, manager, job profile, and direct reports.',
    {},
    async () => {
      const [profile, manager, job, reports] = await Promise.all([
        wd('/workers/me', BASE, ctx),
        wd('/workers/me?expand=managers,supervisoryOrganizations', BASE, ctx),
        wd('/workers/me?expand=jobProfile', BASE, ctx),
        wd('/workers/me/directReports?limit=50', BASE, ctx),
      ]);
      return { content: [{ type: 'text', text: JSON.stringify({
        profile:       profile.ok ? profile.data : { error: profile.error },
        manager:       manager.ok ? manager.data : { error: manager.error },
        jobProfile:    job.ok     ? job.data     : { error: job.error },
        directReports: reports.ok ? reports.data : { error: reports.error },
      }, null, 2) }] };
    });

  server.tool('lookup_worker',
    'Look up a colleague\'s public Workday profile by their Worker ID.',
    { worker_id: z.string().describe('Workday Worker ID') },
    async ({ worker_id }) => ({ content: toText(await wd(`/workers/${encodeURIComponent(worker_id)}`, BASE, ctx)) }));

  server.tool('search_workers',
    'Search for employees by name. Returns ID, title, org, and location.',
    { name: z.string().describe('Name or partial name to search for') },
    async ({ name }) => {
      const r = await wd(`/workers?search=${encodeURIComponent(name)}&limit=20`, BASE, ctx);
      if (!r.ok) return { content: toText(r) };
      const list = Array.isArray(r.data?.data ?? r.data) ? (r.data?.data ?? r.data) : [r.data];
      const summary = list.map(w => ({
        id:       w.id ?? w.worker?.id,
        name:     w.descriptor ?? w.worker?.descriptor,
        title:    w.businessTitle,
        org:      w.primarySupervisoryOrganization?.descriptor,
        location: w.primaryWorkAddressText ?? w.location?.descriptor,
      }));
      return { content: [{ type: 'text', text: JSON.stringify({ total: r.data?.total ?? list.length, workers: summary }, null, 2) }] };
    });

  server.tool('get_my_inbox',
    'Get your Workday inbox — pending action items, approvals, and tasks. Returns the task ID needed for approve_inbox_item.',
    {},
    async () => {
      const r = await wd('/workers/me/inboxTasks?limit=20', BASE, ctx);
      if (!r.ok) return { content: toText(r) };
      const items = r.data?.data ?? [];
      if (items.length === 0) return { content: [{ type: 'text', text: 'Your Workday inbox is empty.' }] };
      return { content: [{ type: 'text', text: JSON.stringify({ total: r.data?.total ?? items.length, inboxItems: items.map(item => ({
        id:             item.id,
        task:           item.descriptor,
        subject:        item.subject?.descriptor,
        overallProcess: item.overallProcess?.descriptor,
        stepType:       item.stepType?.descriptor,
        status:         item.status?.descriptor,
        due:            item.due,
        assigned:       item.assigned,
      })) }, null, 2) }] };
    });

  server.tool('approve_inbox_item',
    'Approve a pending Workday inbox task. Get the task ID from get_my_inbox.',
    {
      event_step_id: z.string().describe('Inbox task ID from get_my_inbox'),
      comment:       z.string().optional().describe('Optional approval comment'),
    },
    async ({ event_step_id, comment }) => {
      const r = await wdPut(`/inboxTasks/${encodeURIComponent(event_step_id)}?type=approval`, comment ? { comment } : {}, BASE, ctx);
      return { content: toText(r) };
    });

  server.tool('deny_inbox_item',
    'Deny a pending Workday inbox task. Get the task ID from get_my_inbox.',
    {
      event_step_id: z.string().describe('Inbox task ID from get_my_inbox'),
      comment:       z.string().optional().describe('Reason for denial (recommended)'),
    },
    async ({ event_step_id, comment }) => {
      const r = await wdPut(`/inboxTasks/${encodeURIComponent(event_step_id)}?type=denial`, comment ? { comment } : {}, BASE, ctx);
      return { content: toText(r) };
    });

  server.tool('get_my_time_off',
    'Get your scheduled time off entries.',
    {},
    async () => {
      const id = await getMyId(ctx);
      if (!id) return { content: [{ type: 'text', text: 'Could not resolve Worker ID.' }] };
      return { content: toText(await wd(`/workers/${encodeURIComponent(id)}/timeOffDetails`, BASE_ABSENCE, ctx)) };
    });

  server.tool('get_my_time_off_balance',
    'Get your current PTO and absence balances (vacation days remaining, sick days, etc.).',
    {},
    async () => {
      const id = await getMyId(ctx);
      if (!id) return { content: [{ type: 'text', text: 'Could not resolve Worker ID.' }] };
      return { content: toText(await wd(`/balances?worker=${encodeURIComponent(id)}`, BASE_ABSENCE, ctx)) };
    });

  server.tool('get_eligible_absence_types',
    'Get the absence types you can request (Vacation, Sick, Personal, etc.).',
    {},
    async () => {
      const id = await getMyId(ctx);
      if (!id) return { content: [{ type: 'text', text: 'Could not resolve Worker ID.' }] };
      return { content: toText(await wd(`/workers/${encodeURIComponent(id)}/eligibleAbsenceTypes`, BASE_ABSENCE, ctx)) };
    });

  server.tool('request_time_off',
    'Submit a time off request. Get the absence type ID from get_eligible_absence_types.',
    {
      date:            z.string().describe('Date in YYYY-MM-DD format'),
      absence_type_id: z.string().describe('Absence type ID from get_eligible_absence_types'),
      daily_quantity:  z.string().optional().describe('Hours (default "8" for full day)'),
      comment:         z.string().optional().describe('Optional reason'),
    },
    async ({ date, absence_type_id, daily_quantity = '8', comment }) => {
      const id = await getMyId(ctx);
      if (!id) return { content: [{ type: 'text', text: 'Could not resolve Worker ID.' }] };
      const r = await wdPost(`/workers/${encodeURIComponent(id)}/requestTimeOff`, {
        days: [{ date, timeOffType: { id: absence_type_id }, dailyQuantity: parseFloat(daily_quantity), ...(comment ? { comment } : {}) }],
      }, BASE_ABSENCE, ctx);
      return { content: toText(r) };
    });

  server.tool('get_org_chart',
    'Get the org chart for a supervisory organization. Defaults to your own org.',
    { org_id: z.string().optional().describe('Supervisory Org ID. Leave blank for your own.') },
    async ({ org_id }) => {
      let id = org_id;
      if (!id) {
        const p = await wd('/workers/me', BASE, ctx);
        id = p.data?.primarySupervisoryOrganization?.id;
        if (!id) return { content: [{ type: 'text', text: 'Could not determine your org. Provide an org_id.' }] };
      }
      return { content: toText(await wd(`/supervisoryOrganizations/${encodeURIComponent(id)}/orgChart?limit=50`, BASE_STAFFING, ctx)) };
    });

  server.tool('get_org_members',
    'Get all workers in a supervisory organization. Defaults to your own org.',
    { org_id: z.string().optional().describe('Supervisory Org ID. Leave blank for your own.') },
    async ({ org_id }) => {
      let id = org_id;
      if (!id) {
        const p = await wd('/workers/me', BASE, ctx);
        id = p.data?.primarySupervisoryOrganization?.id;
        if (!id) return { content: [{ type: 'text', text: 'Could not determine your org. Provide an org_id.' }] };
      }
      return { content: toText(await wd(`/supervisoryOrganizations/${encodeURIComponent(id)}/members?limit=50`, BASE_STAFFING, ctx)) };
    });

  server.tool('get_worker_organizations',
    'Get all organizations a worker belongs to: company, cost center, business unit, region, etc.',
    { worker_id: z.string().optional().describe('Worker ID. Leave blank for yourself.') },
    async ({ worker_id }) => {
      const id = worker_id ?? await getMyId(ctx);
      if (!id) return { content: [{ type: 'text', text: 'Could not resolve Worker ID.' }] };
      return { content: toText(await wd(`/workers/${encodeURIComponent(id)}/organizations?limit=50`, BASE_COMMON, ctx)) };
    });

  server.tool('get_my_worker_history',
    'Get your employment history: role changes, transfers, promotions, and org moves.',
    {},
    async () => {
      const id = await getMyId(ctx);
      if (!id) return { content: [{ type: 'text', text: 'Could not resolve Worker ID.' }] };
      return { content: toText(await wd(`/workers/${encodeURIComponent(id)}/history?limit=50`, BASE_COMMON, ctx)) };
    });

  server.tool('get_job_profiles',
    'Browse Workday job profiles — levels, families, management levels. Optionally filter by name.',
    {
      search:           z.string().optional().describe('Filter by name (e.g. "Engineer", "Manager")'),
      include_inactive: z.boolean().optional().describe('Include inactive profiles (default false)'),
    },
    async ({ search, include_inactive = false }) => {
      const p = new URLSearchParams({ limit: '50' });
      if (search)           p.set('search', search);
      if (include_inactive) p.set('includeInactive', 'true');
      return { content: toText(await wd(`/jobProfiles?${p}`, BASE_STAFFING, ctx)) };
    });

  server.tool('get_worker_compensation',
    'Get compensation data for a worker. Returns 403 if your token lacks compensation scope.',
    { worker_id: z.string().optional().describe('Worker ID. Leave blank for yourself.') },
    async ({ worker_id }) => {
      const id = worker_id ?? await getMyId(ctx);
      if (!id) return { content: [{ type: 'text', text: 'Could not resolve Worker ID.' }] };
      return { content: toText(await wd(`/workers/${encodeURIComponent(id)}`, BASE_COMPENSATION, ctx)) };
    });

  server.tool('get_my_benefits',
    'Get your current Workday benefit elections: medical, dental, vision, accident, and hospital indemnity. NOTE: 401k contributions and balances are managed at Fidelity (fidelity.com) — not in Workday. ESPP contributions and balances are managed at Schwab (schwab.com) — not in Workday. If asked about 401k or ESPP, redirect the user to those platforms.',
    {},
    async () => ({ content: toText(await wd('/employeeEnrollmentEvent', BASE_BENEFITS, ctx)) }));

  server.tool('get_orgs_i_manage',
    'Get supervisory organizations you manage. Returns empty if you are not a manager.',
    {},
    async () => {
      const id = await getMyId(ctx);
      if (!id) return { content: [{ type: 'text', text: 'Could not resolve Worker ID.' }] };
      return { content: toText(await wd(`/workers/${encodeURIComponent(id)}/supervisoryOrganizationsManaged?limit=20`, BASE_COMMON, ctx)) };
    });

  server.tool('get_event_status',
    'Get the status and steps of a Workday business process event by its WID.',
    { event_wid: z.string().describe('Business process event WID') },
    async ({ event_wid }) => {
      const [event, remaining, completed] = await Promise.all([
        wd(`/events/${encodeURIComponent(event_wid)}`, BASE_BP, ctx),
        wd(`/events/${encodeURIComponent(event_wid)}/remainingSteps`, BASE_BP, ctx),
        wd(`/events/${encodeURIComponent(event_wid)}/completedSteps`, BASE_BP, ctx),
      ]);
      return { content: [{ type: 'text', text: JSON.stringify({
        event:          event.data     ?? event.error,
        remainingSteps: remaining.data ?? remaining.error,
        completedSteps: completed.data ?? completed.error,
      }, null, 2) }] };
    });

  server.tool('request_one_time_payment',
    'Submit a one-time payment (spot bonus) for a worker via Workday SOAP.',
    {
      worker_wid:      z.string().describe('Workday WID of the recipient (from search_workers or lookup_worker)'),
      reason_id:       z.string().describe('General_Event_Subcategory_ID for the reason'),
      amount:          z.string().describe('Payment amount (e.g. "200")'),
      payment_plan_id: z.string().optional().describe('One-Time_Payment_Plan_ID. Defaults to ONE-TIME_PAYMENT_AMOUNT_PLAN-6-7'),
      effective_date:  z.string().optional().describe('YYYY-MM-DD. Defaults to today.'),
      comment:         z.string().optional().describe('Comment for the payment'),
    },
    async ({ worker_wid, reason_id, amount, payment_plan_id = 'ONE-TIME_PAYMENT_AMOUNT_PLAN-6-7', effective_date, comment = '' }) => {
      const date = effective_date ?? new Date().toISOString().split('T')[0];
      const xml = `<?xml version="1.0" encoding="UTF-8" standalone="no"?>
<env:Envelope xmlns:env="http://schemas.xmlsoap.org/soap/envelope/">
    <env:Body>
        <wd:Request_One-Time_Payment_Request xmlns:wd="urn:com.workday/bsvc" wd:version="v46.0">
            <wd:Business_Process_Parameters>
                <wd:Auto_Complete>true</wd:Auto_Complete>
                <wd:Run_Now>true</wd:Run_Now>
                <wd:Discard_On_Exit_Validation_Error>false</wd:Discard_On_Exit_Validation_Error>
                <wd:Comment_Data><wd:Comment>${comment}</wd:Comment></wd:Comment_Data>
            </wd:Business_Process_Parameters>
            <wd:One-Time_Payment_Data>
                <wd:Employee_Reference><wd:ID wd:type="WID">${worker_wid}</wd:ID></wd:Employee_Reference>
                <wd:Effective_Date>${date}</wd:Effective_Date>
                <wd:Employee_Visibility_Date>${date}</wd:Employee_Visibility_Date>
                <wd:Reason_Reference><wd:ID wd:type="General_Event_Subcategory_ID">${reason_id}</wd:ID></wd:Reason_Reference>
                <wd:One-Time_Payment_Sub_Data>
                    <wd:One_Time_Payment_Plan_Reference><wd:ID wd:type="One-Time_Payment_Plan_ID">${payment_plan_id}</wd:ID></wd:One_Time_Payment_Plan_Reference>
                    <wd:Scheduled_Payment_Date>${date}</wd:Scheduled_Payment_Date>
                    <wd:Amount>${parseFloat(amount)}</wd:Amount>
                    <wd:Currency_Reference><wd:ID wd:type="Currency_ID">USD</wd:ID></wd:Currency_Reference>
                    <wd:Comment>${comment}</wd:Comment>
                </wd:One-Time_Payment_Sub_Data>
            </wd:One-Time_Payment_Data>
        </wd:Request_One-Time_Payment_Request>
    </env:Body>
</env:Envelope>`;
      const r = await wdSoap('Compensation', 'v46.0', xml, ctx);
      return { content: [{ type: 'text', text: r.ok ? `Success:\n${r.data}` : `Error ${r.status}:\n${JSON.stringify(r.error)}` }] };
    });

  // ── Admin: Pay Group + Hire Business Process ──────────────────────────────

  server.tool('get_pay_groups',
    'List available Workday pay groups. Use when completing a hire step that requires assigning a pay group.',
    {},
    async () => {
      const r = await wd('/payGroups?limit=100', BASE_PAYROLL, ctx);
      if (!r.ok) return { content: toText(r) };
      const groups = (r.data?.data ?? []).map(g => ({ id: g.id, name: g.descriptor }));
      return { content: [{ type: 'text', text: JSON.stringify({ total: r.data?.total, payGroups: groups }, null, 2) }] };
    });

  server.tool('get_hire_details',
    'Get details of a hire business process event — who is being hired, position, start date, org, and remaining steps. Use to understand context before completing a hire step. Pass the inbox task ID from get_my_inbox.',
    { event_id: z.string().describe('Inbox task ID from get_my_inbox (the id field)') },
    async ({ event_id }) => {
      const [event, remaining, completed] = await Promise.all([
        wd(`/events/${encodeURIComponent(event_id)}`, BASE_BP, ctx),
        wd(`/events/${encodeURIComponent(event_id)}/remainingSteps`, BASE_BP, ctx),
        wd(`/events/${encodeURIComponent(event_id)}/completedSteps`, BASE_BP, ctx),
      ]);
      return { content: [{ type: 'text', text: JSON.stringify({
        event:          event.data     ?? event.error,
        remainingSteps: remaining.data ?? remaining.error,
        completedSteps: completed.data ?? completed.error,
      }, null, 2) }] };
    });

  server.tool('assign_pay_group',
    'Complete the Assign Pay Group step in a hire business process. Get the inbox task ID from get_my_inbox and the pay group ID from get_pay_groups.',
    {
      event_step_id: z.string().describe('Inbox task ID from get_my_inbox (the id field)'),
      pay_group_id:  z.string().describe('Pay group ID from get_pay_groups'),
      comment:       z.string().optional().describe('Optional comment'),
    },
    async ({ event_step_id, pay_group_id, comment }) => {
      const body = { payGroup: { id: pay_group_id }, ...(comment ? { comment } : {}) };
      const r = await wdPut(`/inboxTasks/${encodeURIComponent(event_step_id)}?type=assignPayGroup`, body, BASE, ctx);
      return { content: toText(r) };
    });

  // ── Ported from mcp-server.mjs — SOAP-based rich tools ────────────────────

  server.tool('get_my_compensation',
    'Get your compensation data via SOAP. Use for questions like: what\'s my salary, how much do I make, what\'s my pay, what grade am I, what\'s my comp band.',
    {},
    async () => {
      try {
        const wid = await getMyId(ctx);
        if (!wid) return { content: [{ type: 'text', text: 'Could not resolve Worker ID.' }] };
        const xml = await wdGetWorkers(wid, { compensation: true }, ctx);
        return { content: [{ type: 'text', text: formatCompensation(parseCompensation(xml)) }] };
      } catch (e) { return { content: [{ type: 'text', text: `Error: ${e.message}` }] }; }
    });

  server.tool('request_one_time_payment_soap',
    'Submit a one-time payment (spot bonus) via Workday SOAP API. Use when REST returns 403.',
    {
      worker_wid:      z.string().describe('Workday WID of the recipient'),
      reason_id:       z.string().describe('General_Event_Subcategory_ID for the reason'),
      amount:          z.string().describe('Payment amount (e.g. "200")'),
      payment_plan_id: z.string().optional().describe('One-Time_Payment_Plan_ID. Defaults to ONE-TIME_PAYMENT_AMOUNT_PLAN-6-7'),
      effective_date:  z.string().optional().describe('YYYY-MM-DD. Defaults to today.'),
      comment:         z.string().optional().describe('Comment for the payment'),
    },
    async ({ worker_wid, reason_id, amount, payment_plan_id = 'ONE-TIME_PAYMENT_AMOUNT_PLAN-6-7', effective_date, comment = '' }) => {
      const date = effective_date ?? new Date().toISOString().split('T')[0];
      const xml = `<?xml version="1.0" encoding="UTF-8" standalone="no"?>
<env:Envelope xmlns:env="http://schemas.xmlsoap.org/soap/envelope/">
    <env:Body>
        <wd:Request_One-Time_Payment_Request xmlns:wd="urn:com.workday/bsvc" wd:version="v46.0">
            <wd:Business_Process_Parameters>
                <wd:Auto_Complete>true</wd:Auto_Complete><wd:Run_Now>true</wd:Run_Now>
                <wd:Discard_On_Exit_Validation_Error>false</wd:Discard_On_Exit_Validation_Error>
                <wd:Comment_Data><wd:Comment>${comment}</wd:Comment></wd:Comment_Data>
            </wd:Business_Process_Parameters>
            <wd:One-Time_Payment_Data>
                <wd:Employee_Reference><wd:ID wd:type="WID">${worker_wid}</wd:ID></wd:Employee_Reference>
                <wd:Effective_Date>${date}</wd:Effective_Date>
                <wd:Employee_Visibility_Date>${date}</wd:Employee_Visibility_Date>
                <wd:Reason_Reference><wd:ID wd:type="General_Event_Subcategory_ID">${reason_id}</wd:ID></wd:Reason_Reference>
                <wd:One-Time_Payment_Sub_Data>
                    <wd:One_Time_Payment_Plan_Reference><wd:ID wd:type="One-Time_Payment_Plan_ID">${payment_plan_id}</wd:ID></wd:One_Time_Payment_Plan_Reference>
                    <wd:Scheduled_Payment_Date>${date}</wd:Scheduled_Payment_Date>
                    <wd:Amount>${parseFloat(amount)}</wd:Amount>
                    <wd:Currency_Reference><wd:ID wd:type="Currency_ID">USD</wd:ID></wd:Currency_Reference>
                    <wd:Comment>${comment}</wd:Comment>
                </wd:One-Time_Payment_Sub_Data>
            </wd:One-Time_Payment_Data>
        </wd:Request_One-Time_Payment_Request>
    </env:Body>
</env:Envelope>`;
      const r = await wdSoap('Compensation', 'v46.0', xml, ctx);
      return { content: [{ type: 'text', text: r.ok ? `Success:\n${r.data}` : `Error ${r.status}:\n${JSON.stringify(r.error)}` }] };
    });

  server.tool('get_my_benefit_enrollments',
    'Get current Workday benefit enrollments: medical, dental, vision, HSA, FSA, insurance, and dependents. IMPORTANT: Do NOT assert IRS contribution limits (HSA, FSA, 401k) — these change annually. If asked whether an election amount is valid or at the limit, say you cannot verify current IRS limits and suggest checking irs.gov. NOTE: 401k is managed at Fidelity (fidelity.com) — not in Workday. ESPP is managed at Schwab (schwab.com) — not in Workday.',
    {},
    async () => {
      try {
        const wid = await getMyId(ctx);
        if (!wid) return { content: [{ type: 'text', text: 'Could not resolve Worker ID.' }] };
        const xml = await wdGetWorkers(wid, { benefitEnrollments: true, relatedPersons: true }, ctx);
        return { content: [{ type: 'text', text: formatBenefits(parseBenefits(xml)) }] };
      } catch (e) { return { content: [{ type: 'text', text: `Error: ${e.message}` }] }; }
    });

  server.tool('get_my_employment_info',
    'Get employment details from Workday. Use for questions like: how long have I been at Lyft, when did I join, what\'s my job title, what level am I, where do I work, am I full-time, what\'s my employee ID, what\'s my management level, when is my work anniversary.',
    {},
    async () => {
      try {
        const wid = await getMyId(ctx);
        if (!wid) return { content: [{ type: 'text', text: 'Could not resolve Worker ID.' }] };
        const xml = await wdGetWorkers(wid, { employmentInfo: true }, ctx);
        return { content: [{ type: 'text', text: formatEmployment(parseEmployment(xml)) }] };
      } catch (e) { return { content: [{ type: 'text', text: `Error: ${e.message}` }] }; }
    });

  server.tool('get_manager_snapshot',
    'Get a snapshot of direct reports for managers. Use for questions like: tell me about my team, who reports to me, give me a rundown of my reports, what\'s [name]\'s background, how long has [name] been here, what level is [name], prep me for my 1:1 with [name].',
    { worker_id: z.string().optional().describe('WID of a specific direct report. Leave blank for all direct reports.') },
    async ({ worker_id }) => {
      try {
        let targets = [];
        if (worker_id) {
          targets = [{ id: worker_id }];
        } else {
          const r = await wd('/workers/me/directReports?limit=50', BASE, ctx);
          if (!r.ok) return { content: [{ type: 'text', text: `Could not fetch direct reports: ${JSON.stringify(r.error)}` }] };
          targets = (r.data?.data ?? []).map(w => ({ id: w.id, name: w.descriptor }));
          if (targets.length === 0) return { content: [{ type: 'text', text: 'You have no direct reports in Workday.' }] };
        }
        const snapshots = await Promise.all(targets.map(async (t) => {
          try {
            const xml  = await wdGetWorkers(t.id, { employmentInfo: true, compensation: true }, ctx);
            const emp  = parseEmployment(xml);
            const comp = parseCompensation(xml);
            return { name: t.name ?? emp.employeeId, workerId: t.id, jobTitle: emp.jobTitle, jobProfile: emp.jobProfile, managementLevel: emp.managementLevel, location: emp.location, hireDate: emp.hireDate, employeeType: emp.employeeType, compensation: { amount: comp.amount, currency: comp.currency, frequency: comp.frequency, grade: comp.grade, gradeProfile: comp.gradeProfile } };
          } catch (e) { return { workerId: t.id, name: t.name, error: e.message }; }
        }));
        return { content: [{ type: 'text', text: `${snapshots.length} direct report${snapshots.length !== 1 ? 's' : ''}:\n\n${formatManagerSnapshot(snapshots)}` }] };
      } catch (e) { return { content: [{ type: 'text', text: `Error: ${e.message}` }] }; }
    });

  server.tool('get_my_total_rewards',
    'Get the full compensation and benefits package. Use for questions like: what\'s my total comp, what\'s my full package worth, total compensation including benefits, what am I getting paid all-in, what\'s my total rewards.',
    {},
    async () => {
      try {
        const wid = await getMyId(ctx);
        if (!wid) return { content: [{ type: 'text', text: 'Could not resolve Worker ID.' }] };
        const [compXml, benXml] = await Promise.all([
          wdGetWorkers(wid, { compensation: true }, ctx),
          wdGetWorkers(wid, { benefitEnrollments: true, relatedPersons: true }, ctx),
        ]);
        return { content: [{ type: 'text', text: formatTotalRewards(parseCompensation(compXml), parseBenefits(benXml)) }] };
      } catch (e) { return { content: [{ type: 'text', text: `Error: ${e.message}` }] }; }
    });

  server.tool('get_inbox_with_context',
    'Get Workday inbox with context about each requester. Use for questions like: what needs my approval, what\'s waiting for me in Workday, do I have any pending approvals, who is requesting what, show me my approvals with context about who\'s asking.',
    {},
    async () => {
      try {
        const r = await wd('/workers/me/inboxTasks?limit=20', BASE, ctx);
        if (!r.ok) return { content: toText(r) };
        const items = r.data?.data ?? [];
        if (items.length === 0) return { content: [{ type: 'text', text: 'Your Workday inbox is empty — no pending action items.' }] };
        const enriched = await Promise.all(items.map(async (item) => {
          const base = { id: item.id, task: item.descriptor, subject: item.subject?.descriptor, overallProcess: item.overallProcess?.descriptor, stepType: item.stepType?.descriptor, due: item.due };
          const subjectId = item.subject?.id;
          if (subjectId) {
            try {
              const xml = await wdGetWorkers(subjectId, { employmentInfo: true }, ctx);
              const emp = parseEmployment(xml);
              base.requesterContext = { jobTitle: emp.jobTitle, jobProfile: emp.jobProfile, location: emp.location, hireDate: emp.hireDate, employeeType: emp.employeeType };
            } catch (_) {}
          }
          return base;
        }));
        return { content: [{ type: 'text', text: formatInboxWithContext(enriched) }] };
      } catch (e) { return { content: [{ type: 'text', text: `Error: ${e.message}` }] }; }
    });

  server.tool('get_my_paycheck_breakdown',
    'Estimate a per-paycheck breakdown. Use for questions like: what does my paycheck look like, how much do I take home, what are my paycheck deductions, how much goes to benefits each paycheck, what\'s deducted for HSA or FSA, how does my salary break down per paycheck.',
    {},
    async () => {
      try {
        const wid = await getMyId(ctx);
        if (!wid) return { content: [{ type: 'text', text: 'Could not resolve Worker ID.' }] };
        const [compXml, benRest, benXml] = await Promise.all([
          wdGetWorkers(wid, { compensation: true }, ctx),
          wd('/employeeEnrollmentEvent', BASE_BENEFITS, ctx),
          wdGetWorkers(wid, { benefitEnrollments: true }, ctx),
        ]);
        const comp = parseCompensation(compXml);
        const annualSalary = parseFloat(comp.amount ?? 0);
        const PAY_PERIODS  = 26;
        const grossPerCheck = annualSalary / PAY_PERIODS;
        const plans = benRest.ok ? (benRest.data?.data ?? []) : [];
        let totalEmployeeMonthly = 0, totalEmployerMonthly = 0;
        const planLines = [];
        for (const p of plans) {
          const name = p.benefitPlanProviderAndName ?? p.descriptor ?? 'Plan';
          const empCost = parseFloat(p.employeeCostPerPlanFrequency ?? 0);
          const erCost  = parseFloat(p.employerContribution ?? p.employerCostPerPlanFrequency ?? 0);
          if (empCost === 0 && erCost === 0) continue;
          totalEmployeeMonthly += empCost; totalEmployerMonthly += erCost;
          planLines.push({ name, monthlyEmp: empCost, monthlyEr: erCost, perCheck: empCost * 12 / PAY_PERIODS });
        }
        const ben = parseBenefits(benXml);
        const hsaPerCheck = parseFloat(ben.hsa?.annualContribution ?? 0) / PAY_PERIODS;
        const fsaPerCheck = parseFloat(ben.fsa?.annualContribution ?? 0) / PAY_PERIODS;
        const ret401k = ben.retirement?.find(r => r.contributionPct && r.contributionPct !== '0');
        const ret401kPerCheck = ret401k ? grossPerCheck * parseFloat(ret401k.contributionPct) / 100 : 0;
        const totalDeductions = (totalEmployeeMonthly * 12 / PAY_PERIODS) + hsaPerCheck + fsaPerCheck + ret401kPerCheck;
        const f = n => `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
        const lines = [`PAYCHECK ESTIMATE  (bi-weekly · ${PAY_PERIODS} pay periods/year)`, `═══════════════════════════════════════════════`, `Gross pay:              ${f(grossPerCheck)}   (${fmtMoney(annualSalary)}/yr ÷ ${PAY_PERIODS})`, '', `── BENEFITS DEDUCTIONS (employee share) ────────`, ...planLines.map(l => `  ${l.name.padEnd(34)} ${f(l.perCheck)}/check  (${f(l.monthlyEmp)}/mo)`), planLines.length === 0 ? '  No plan premiums found' : null, '', `── PRE-TAX SAVINGS ─────────────────────────────`, hsaPerCheck > 0 ? `  HSA:                              ${f(hsaPerCheck)}/check` : null, fsaPerCheck > 0 ? `  FSA:                              ${f(fsaPerCheck)}/check` : null, ret401kPerCheck > 0 ? `  401(k) ${ret401k.contributionPct}%:                   ${f(ret401kPerCheck)}/check` : null, (hsaPerCheck + fsaPerCheck + ret401kPerCheck) === 0 ? '  No pre-tax elections on file' : null, '', `── EMPLOYER CONTRIBUTIONS (not deducted) ───────`, ...planLines.filter(l => l.monthlyEr > 0).map(l => `  ${l.name.padEnd(34)} ${f(l.monthlyEr * 12 / PAY_PERIODS)}/check`), '', `═══════════════════════════════════════════════`, `Total deductions:       ${f(totalDeductions)}/check`, `Estimated take-home:    ${f(grossPerCheck - totalDeductions)}/check`, '', `Note: Taxes (federal, state, FICA) are NOT included — actual take-home will be lower.`].filter(l => l !== null);
        return { content: [{ type: 'text', text: lines.join('\n') }] };
      } catch (e) { return { content: [{ type: 'text', text: `Error: ${e.message}` }] }; }
    });
}

// ─── OAuth state stores ───────────────────────────────────────────────────────

const pkceStates    = new Map(); // state      → { verifier, flow, userKey?, relayKey?, clientRedirectUri?, clientState?, clientCodeChallenge? }
const userSessions  = new Map(); // userKey    → ctx { token, name, workerId }  (permanent, survives token refresh)
const proxyCodes    = new Map(); // proxyCode  → { workdayToken, clientCodeChallenge, expires }  (MCP OAuth flow)
const tokenCtxCache = new Map(); // token      → ctx  (avoids re-fetching workerId per Workday token)
const relaySessions = new Map(); // relayKey   → { access_token }  (for mcp-server.mjs stdio)
const mcpSessions   = new Map(); // mcpId      → { transport, userName, connectedAt, lastActivity, toolCalls, errors }

// ─── Session persistence ──────────────────────────────────────────────────────
// Survives PM2 restarts so teammates don't need to re-authenticate.

const SESSIONS_FILE = './sessions.json';

function saveSessions() {
  try {
    const data = {};
    for (const [k, v] of userSessions.entries()) {
      data[k] = { token: v.token, name: v.name, workerId: v.workerId };
    }
    writeFileSync(SESSIONS_FILE, JSON.stringify(data, null, 2));
  } catch (e) { process.stderr.write(`[server] Failed to save sessions: ${e.message}\n`); }
}

function loadSessions() {
  try {
    if (!existsSync(SESSIONS_FILE)) return;
    const data = JSON.parse(readFileSync(SESSIONS_FILE, 'utf8'));
    for (const [k, v] of Object.entries(data)) {
      const ctx = createCtx(v.token);
      ctx.name = v.name;
      ctx.workerId = v.workerId;
      userSessions.set(k, ctx);
    }
    process.stderr.write(`[server] Loaded ${Object.keys(data).length} persisted sessions\n`);
  } catch (e) { process.stderr.write(`[server] Failed to load sessions: ${e.message}\n`); }
}

loadSessions();

// ─── Observability ────────────────────────────────────────────────────────────

const MAX_EVENTS = 200;
const eventLog   = []; // { ts, type, user, tool?, detail? }

function logEvent(type, data = {}) {
  eventLog.push({ ts: new Date().toISOString(), type, ...data });
  if (eventLog.length > MAX_EVENTS) eventLog.shift();
}

// ─── HTML helpers ─────────────────────────────────────────────────────────────

const esc = s => String(s ?? '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');

function renderSetupLanding(relayKey) {
  const loginUrl = relayKey ? `/oauth/login?relay=${encodeURIComponent(relayKey)}` : '/oauth/login';
  return `<!DOCTYPE html><html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Workday MCP — Connect</title>
  <style>
    *{box-sizing:border-box;margin:0;padding:0}
    body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;background:#0d1117;color:#e6edf3;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:1.5rem}
    .card{background:#161b22;border:1px solid #30363d;border-radius:12px;padding:2.5rem;max-width:480px;width:100%;text-align:center}
    .logo{font-size:2rem;margin-bottom:1rem}
    h1{font-size:1.4rem;font-weight:700;color:#e6edf3;margin-bottom:.5rem}
    p{color:#8b949e;font-size:.9rem;margin-bottom:2rem;line-height:1.6}
    .btn{display:inline-block;background:#1f6feb;color:#fff;padding:.75rem 2rem;border-radius:8px;text-decoration:none;font-weight:600;font-size:.95rem;transition:background .15s}
    .btn:hover{background:#388bfd}
    .note{margin-top:1.5rem;font-size:.78rem;color:#6e7681;line-height:1.5}
  </style>
</head>
<body>
  <div class="card">
    <div class="logo">🏢</div>
    <h1>Connect to Workday</h1>
    <p>Sign in with your Lyft Workday account to connect Claude Desktop to your Workday data.</p>
    <a href="${esc(loginUrl)}" class="btn">Sign in with Workday</a>
    <p class="note">You'll be redirected to Okta to sign in.<br>No data is stored on this server.</p>
  </div>
</body></html>`;
}

function renderSetupComplete(name, userKey, serverUrl) {
  const directMcpUrl  = `${serverUrl}/mcp/${userKey}`;
  const refreshUrl    = `${serverUrl}/refresh/${userKey}`;

  // Direct config — no OAuth dance, uses the permanent userKey URL
  const directConfigJson = JSON.stringify({
    mcpServers: { 'workday-pkce': { command: 'npx', args: ['mcp-remote', directMcpUrl] } }
  }, null, 2);

  // Claude Code prompt — uses direct URL (most reliable)
  const claudePrompt = `Please set up the Workday MCP server for me in Claude Desktop. Here is what you need to do:

1. Find the Claude Desktop config file. It is usually at one of these paths:
   - macOS: ~/Library/Application Support/Claude/claude_desktop_config.json
   - Windows: %APPDATA%\\Claude\\claude_desktop_config.json
   Search for the file if it is not in those locations (look for claude_desktop_config.json anywhere under the home directory). If the file does not exist yet, create it.

2. Read the file (or start with {} if it is new). Add the following entry under "mcpServers" — do not remove any existing entries:
${directConfigJson}

   IMPORTANT: The "command" value must be the full path to npx on this machine. Run "which npx" in Terminal and use that path. Common paths: /opt/homebrew/bin/npx (Apple Silicon Mac), /usr/local/bin/npx (Intel Mac).

3. Save the file.

4. Tell me where you found (or created) the config file and confirm the change was saved.

5. Remind me to fully quit Claude Desktop (File > Quit or Cmd+Q) and reopen it.

6. After I tell you Claude Desktop is back open, ask me to say "What's my PTO balance?" to confirm Workday is connected.`;

  return `<!DOCTYPE html><html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Workday MCP — Setup Complete</title>
  <style>
    *{box-sizing:border-box;margin:0;padding:0}
    body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;background:#0d1117;color:#e6edf3;padding:1.5rem;line-height:1.6}
    .wrap{max-width:680px;margin:0 auto}
    .header{display:flex;align-items:center;gap:1rem;margin-bottom:2rem}
    .avatar{width:48px;height:48px;background:#1f6feb;border-radius:50%;display:flex;align-items:center;justify-content:center;font-weight:700;font-size:1.2rem;flex-shrink:0}
    h1{font-size:1.3rem;font-weight:700}
    .sub{color:#8b949e;font-size:.85rem}
    h2{font-size:.8rem;font-weight:700;text-transform:uppercase;letter-spacing:.06em;color:#8b949e;margin:1.5rem 0 .6rem}
    .code-wrap{position:relative;background:#161b22;border:1px solid #30363d;border-radius:8px;overflow:hidden}
    pre{padding:1rem;font-family:'SFMono-Regular',Consolas,monospace;font-size:.8rem;color:#e6edf3;overflow-x:auto;white-space:pre-wrap;word-break:break-all}
    .copy-btn{position:absolute;top:.5rem;right:.5rem;background:#21262d;border:1px solid #30363d;color:#e6edf3;padding:.3rem .7rem;border-radius:5px;cursor:pointer;font-size:.75rem;font-weight:600}
    .copy-btn:hover{background:#30363d}
    .highlight{border-color:#1f6feb!important;box-shadow:0 0 0 1px #1f6feb33}
    .highlight-green{border-color:#238636!important;box-shadow:0 0 0 1px #23863633}
    .badge{display:inline-block;font-size:.7rem;font-weight:700;padding:.15rem .5rem;border-radius:4px;text-transform:uppercase;letter-spacing:.05em;margin-bottom:.6rem}
    .badge-blue{background:#1f6feb22;border:1px solid #1f6feb66;color:#79c0ff}
    .badge-green{background:#23863622;border:1px solid #23863666;color:#3fb950}
    .steps{margin-top:1rem}
    .step{display:flex;gap:.85rem;align-items:flex-start;padding:.7rem 0;border-bottom:1px solid #21262d}
    .step:last-child{border-bottom:none}
    .num{background:#1f6feb;color:#fff;border-radius:50%;width:22px;height:22px;display:flex;align-items:center;justify-content:center;font-size:.72rem;font-weight:700;flex-shrink:0;margin-top:.15rem}
    .step p{font-size:.87rem;color:#e6edf3}
    .step code{background:#21262d;padding:.1rem .35rem;border-radius:3px;font-size:.78rem;color:#79c0ff}
    .info{background:#0c1f3a;border:1px solid #1f6feb55;border-radius:8px;padding:.85rem 1rem;margin-top:1rem;font-size:.82rem;color:#79c0ff}
    .warning{background:#271a0c;border:1px solid #6e4c1e;border-radius:8px;padding:.85rem 1rem;margin-top:1.5rem;font-size:.82rem;color:#e3b341}
    .reauth{margin-top:.5rem}
    .reauth a{color:#388bfd;font-size:.82rem}
    .divider{border:none;border-top:1px solid #21262d;margin:2rem 0}
    .muted{color:#8b949e;font-size:.82rem;margin-top:.5rem}
    .url-key{font-family:'SFMono-Regular',Consolas,monospace;font-size:.75rem;color:#8b949e;word-break:break-all;margin-top:.4rem}
  </style>
</head>
<body><div class="wrap">
  <div class="header">
    <div class="avatar">${esc(name.split(' ').map(p=>p[0]).slice(0,2).join('').toUpperCase())}</div>
    <div>
      <h1>Welcome, ${esc(name.split(' ')[0])}! You're authenticated.</h1>
      <p class="sub">Your personal MCP endpoint is ready — no login window needed in Claude Desktop.</p>
    </div>
  </div>

  <div class="badge badge-blue">Step 1 — Recommended: Use Claude Code</div>
  <h2>Paste this into Claude Code chat</h2>
  <div class="code-wrap highlight">
    <pre id="cprompt">${esc(claudePrompt)}</pre>
    <button class="copy-btn" onclick="copy('cprompt',this)">Copy</button>
  </div>
  <p class="muted">Claude Code will find your config file, add the Workday entry with the correct npx path, and walk you through restarting Claude Desktop.</p>

  <div class="divider"></div>

  <div class="badge badge-green">Step 1 — Alternative: Manual setup</div>
  <h2>Your personal config snippet</h2>
  <div class="code-wrap highlight-green">
    <pre id="cfg">${esc(directConfigJson)}</pre>
    <button class="copy-btn" onclick="copy('cfg',this)">Copy</button>
  </div>
  <div class="info">
    ⚡ <strong>No OAuth popup needed.</strong> This URL contains your personal session key — Claude Desktop connects instantly without a login window.<br><br>
    Run <code>which npx</code> in Terminal and replace <code>npx</code> with the full path shown (e.g. <code>/opt/homebrew/bin/npx</code> on Apple Silicon Macs).
  </div>

  <h2 style="margin-top:1.5rem">Step 2 — Add to Claude Desktop config</h2>
  <div class="steps">
    <div class="step"><div class="num">1</div><p>Open <code>~/Library/Application Support/Claude/claude_desktop_config.json</code> (create it if it doesn't exist).</p></div>
    <div class="step"><div class="num">2</div><p>Paste the <code>"workday-pkce"</code> block into <code>mcpServers</code>. Replace <code>npx</code> with the full path from <code>which npx</code>.</p></div>
    <div class="step"><div class="num">3</div><p>Quit Claude Desktop fully (⌘Q), then reopen it. Ask: <em>"What's my PTO balance?"</em></p></div>
  </div>

  <div class="warning">
    ⚠️ <strong>Token expires in ~1 hour.</strong> When it expires, Claude will return an error. Visit the link below to refresh — your config never changes.
    <div class="reauth"><a href="${esc(refreshUrl)}">Refresh my token →</a></div>
  </div>

  <p class="url-key">Your endpoint: ${esc(directMcpUrl)}</p>

</div>

<script>
function copy(id, btn) {
  navigator.clipboard.writeText(document.getElementById(id).textContent).then(() => {
    btn.textContent = 'Copied!'; btn.style.background='#1a3f2b'; btn.style.color='#3fb950';
    setTimeout(() => { btn.textContent='Copy'; btn.style.background=''; btn.style.color=''; }, 2000);
  });
}
</script>
</body></html>`;
}

// ─── Express app ──────────────────────────────────────────────────────────────

const app = express();
app.use(express.json());

// Health
app.get('/health', (_req, res) => res.json({ status: 'ok', url: SERVER_URL, tenant: WORKDAY_TENANT_ID }));

// ── MCP OAuth 2.0 Discovery (RFC 9728 + AS metadata) ─────────────────────────
// Claude Desktop fetches these after receiving a 401 from /mcp, then handles
// the full OAuth flow automatically — no manual token setup needed.

app.get('/.well-known/oauth-protected-resource/mcp', (_req, res) => {
  res.json({
    resource:                   `${SERVER_URL}/mcp`,
    authorization_servers:      [SERVER_URL],
    bearer_methods_supported:   ['header'],
    scopes_supported:           SCOPES.split(' '),
    resource_documentation:     `${SERVER_URL}/setup`,
  });
});

app.get('/.well-known/oauth-authorization-server', (_req, res) => {
  res.json({
    issuer:                             SERVER_URL,
    authorization_endpoint:             `${SERVER_URL}/authorize`,
    token_endpoint:                     `${SERVER_URL}/token`,
    registration_endpoint:              `${SERVER_URL}/register`,
    response_types_supported:           ['code'],
    grant_types_supported:              ['authorization_code'],
    code_challenge_methods_supported:   ['S256'],
    scopes_supported:                   SCOPES.split(' '),
  });
});

// ── /register — RFC 7591 Dynamic Client Registration ─────────────────────────
// mcp-remote requires this endpoint to exist. We accept any client and return
// a stable client_id so mcp-remote can proceed to the PKCE authorization flow.
app.post('/register', (req, res) => {
  const clientId = `mcp-${randomBytes(8).toString('hex')}`;
  process.stderr.write(`[oauth] /register — new client registered: ${clientId}\n`);
  logEvent('register', { detail: `new client: ${clientId}` });
  res.status(201).json({
    client_id:                clientId,
    client_id_issued_at:      Math.floor(Date.now() / 1000),
    redirect_uris:            req.body?.redirect_uris ?? [],
    grant_types:              req.body?.grant_types   ?? ['authorization_code'],
    response_types:           req.body?.response_types ?? ['code'],
    token_endpoint_auth_method: 'none',
  });
});

// ── /authorize — Claude Desktop sends its PKCE request here ──────────────────
// We accept localhost redirect URIs (Claude Desktop uses these), then proxy
// through to Workday using our HTTPS Codespace callback. Workday never sees
// a localhost URL — it only ever redirects to https://CODESPACE/callback.

app.get('/authorize', (req, res) => {
  const { redirect_uri, code_challenge, state, scope, client_id } = req.query;

  process.stderr.write(`[oauth] /authorize hit — client_id=${client_id} redirect_uri=${redirect_uri}\n`);
  logEvent('oauth_authorize', { detail: `client=${client_id} redirect=${redirect_uri}` });

  const workdayVerifier  = genVerifier();
  const workdayChallenge = genChallenge(workdayVerifier);
  const workdayState     = randomBytes(16).toString('hex');

  pkceStates.set(workdayState, {
    verifier:            workdayVerifier,
    flow:                'mcp_oauth',
    clientRedirectUri:   redirect_uri,
    clientState:         state,
    clientCodeChallenge: code_challenge,
    relayKey:            null,
    userKey:             null,
  });

  const authUrl = `${AUTH_BASE}?${new URLSearchParams({
    client_id:             WORKDAY_CLIENT_ID,
    response_type:         'code',
    redirect_uri:          REDIRECT_URI,        // HTTPS Codespace URL ✓
    scope:                 scope || SCOPES,
    code_challenge:        workdayChallenge,
    code_challenge_method: 'S256',
    state:                 workdayState,
  })}`;

  process.stderr.write(`[oauth] Redirecting browser to Workday auth\n`);
  res.redirect(authUrl);
});

// ── /token — Claude Desktop exchanges its proxy code for the Workday token ────
// We validate the client's PKCE code_verifier, then return the real Workday
// access_token. Claude Desktop stores it and sends it as Bearer on /mcp.

app.post('/token', express.urlencoded({ extended: true }), (req, res) => {
  const { code, code_verifier, grant_type } = req.body;

  process.stderr.write(`[oauth] /token hit — grant_type=${grant_type} code=${code?.slice(0,8)}...\n`);

  if (grant_type !== 'authorization_code') {
    process.stderr.write(`[oauth] /token error — unsupported grant_type: ${grant_type}\n`);
    return res.status(400).json({ error: 'unsupported_grant_type' });
  }

  const pending = proxyCodes.get(code);
  if (!pending) {
    process.stderr.write(`[oauth] /token error — unknown or expired proxy code\n`);
    logEvent('error', { user: 'unknown', detail: 'token exchange failed: unknown proxy code' });
    return res.status(400).json({ error: 'invalid_grant', error_description: 'Unknown or expired code' });
  }
  if (pending.expires < Date.now()) {
    proxyCodes.delete(code);
    process.stderr.write(`[oauth] /token error — proxy code expired\n`);
    logEvent('error', { user: 'unknown', detail: 'token exchange failed: proxy code expired' });
    return res.status(400).json({ error: 'invalid_grant', error_description: 'Code expired' });
  }

  // Validate PKCE: BASE64URL(SHA256(code_verifier)) must equal the challenge the client sent
  const expectedChallenge = genChallenge(code_verifier);
  if (expectedChallenge !== pending.clientCodeChallenge) {
    process.stderr.write(`[oauth] /token error — PKCE verification failed\n`);
    logEvent('error', { user: 'unknown', detail: 'token exchange failed: PKCE mismatch' });
    return res.status(400).json({ error: 'invalid_grant', error_description: 'PKCE verification failed' });
  }

  proxyCodes.delete(code);
  process.stderr.write(`[oauth] /token success — token issued to mcp-remote ✓\n`);
  logEvent('token_issued', { detail: 'mcp-remote received Workday token' });

  res.json({
    access_token: pending.workdayToken,
    token_type:   'Bearer',
    expires_in:   3600,
    scope:        SCOPES,
  });
});

// ── Session relay (for mcp-server.mjs stdio) ──────────────────────────────────
// mcp-server.mjs polls GET /session/:key after user opens /?session=KEY
app.get('/session/:key', (req, res) => {
  const s = relaySessions.get(req.params.key);
  if (s) { relaySessions.delete(req.params.key); res.json(s); }
  else res.status(204).end();
});

// Landing page — handles ?session=KEY from mcp-server.mjs opening the browser
app.get('/', (req, res) => {
  const relayKey = req.query.session;
  res.send(renderSetupLanding(relayKey || null));
});

// ── Setup page ────────────────────────────────────────────────────────────────
app.get('/setup', (req, res) => {
  const userKey = req.query.key;
  const ctx     = userKey ? userSessions.get(userKey) : null;
  if (ctx?.token) {
    res.send(renderSetupComplete(ctx.name, userKey, SERVER_URL));
  } else {
    res.send(renderSetupLanding(null));
  }
});

// ── Token refresh (permanent key, no config change needed) ────────────────────
app.get('/refresh/:userKey', (req, res) => {
  const { userKey } = req.params;
  if (!userSessions.has(userKey)) {
    return res.status(404).send('<p>Unknown user key. <a href="/setup">Authenticate fresh</a></p>');
  }
  // Kick off OAuth again, carrying the existing userKey so callback updates in-place
  res.redirect(`/oauth/login?userKey=${encodeURIComponent(userKey)}`);
});

// ── OAuth PKCE flow ───────────────────────────────────────────────────────────
app.get('/oauth/login', (req, res) => {
  const relayKey    = req.query.relay    || null;
  const userKey     = req.query.userKey  || null;   // set for token-refresh flows
  const verifier    = genVerifier();
  const challenge   = genChallenge(verifier);
  const state       = randomBytes(16).toString('hex');

  pkceStates.set(state, { verifier, flow: 'setup', userKey, relayKey });

  const authUrl = `${AUTH_BASE}?${new URLSearchParams({
    client_id:             WORKDAY_CLIENT_ID,
    response_type:         'code',
    redirect_uri:          REDIRECT_URI,
    scope:                 SCOPES,
    code_challenge:        challenge,
    code_challenge_method: 'S256',
    state,
  })}`;

  res.redirect(authUrl);
});

app.get('/callback', async (req, res) => {
  const { code, state, error } = req.query;

  if (error) {
    return res.status(400).send(`<p>Auth error: ${esc(error)}</p><p><a href="/setup">Try again</a></p>`);
  }

  const pkce = pkceStates.get(state);
  if (!pkce) return res.status(400).send('<p>Invalid or expired state. <a href="/setup">Try again</a></p>');
  pkceStates.delete(state);

  try {
    // Exchange code for token
    const tokenRes = await axios.post(TOKEN_URL,
      new URLSearchParams({
        grant_type:    'authorization_code',
        client_id:     WORKDAY_CLIENT_ID,
        code,
        redirect_uri:  REDIRECT_URI,
        code_verifier: pkce.verifier,
      }).toString(),
      { headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }
    );

    const token = tokenRes.data.access_token;

    // ── MCP OAuth flow: proxy code → Claude Desktop localhost callback ─────────
    if (pkce.flow === 'mcp_oauth') {
      const proxyCode = randomBytes(16).toString('hex');
      proxyCodes.set(proxyCode, {
        workdayToken:        token,
        clientCodeChallenge: pkce.clientCodeChallenge,
        expires:             Date.now() + 120_000, // 2 min to exchange
      });

      // mcp-remote running against a Codespace constructs its redirect_uri as
      // https://CODESPACE-PORT.app.github.dev/... — but the actual listener is
      // on localhost:PORT on the user's machine. Rewrite it back to localhost.
      // Derived from SERVER_URL so no env var dependency.
      let callbackUri = pkce.clientRedirectUri;
      try {
        const cbUrl  = new URL(callbackUri);
        const srvUrl = new URL(SERVER_URL);
        // Both hostnames follow pattern: NAME-PORT.DOMAIN
        // e.g. miniature-goldfish-5rp545gv4j5c4vpv-7255.app.github.dev
        const srvMatch = srvUrl.hostname.match(/^(.+)-(\d+)\.(.+)$/);
        const cbMatch  = cbUrl.hostname.match(/^(.+)-(\d+)\.(.+)$/);
        if (srvMatch && cbMatch && srvMatch[1] === cbMatch[1] && srvMatch[3] === cbMatch[3]) {
          // Same Codespace, different port — rewrite to localhost
          process.stderr.write(`[server] Rewriting Codespace callback ${callbackUri} → localhost:${cbMatch[2]}\n`);
          cbUrl.protocol = 'http:';
          cbUrl.hostname = 'localhost';
          cbUrl.port     = cbMatch[2];
          callbackUri    = cbUrl.toString();
        }
      } catch (_) {}

      process.stderr.write(`[server] MCP OAuth: redirecting proxy code to ${callbackUri}\n`);
      const dest = new URL(callbackUri);
      dest.searchParams.set('code', proxyCode);
      if (pkce.clientState) dest.searchParams.set('state', pkce.clientState);
      return res.redirect(dest.toString());
    }

    // ── Setup page flow: mint/refresh permanent userKey ────────────────────────
    let name = 'Workday User';
    try {
      const r = await axios.get(`${BASE}/workers/me`, { headers: { Authorization: `Bearer ${token}` } });
      name = r.data?.descriptor ?? name;
    } catch (_) {}

    const userKey  = pkce.userKey ?? randomBytes(16).toString('hex');
    const isRefresh = !!pkce.userKey;
    logEvent('auth', { user: name, detail: isRefresh ? 'token_refresh' : 'new_session' });
    if (userSessions.has(userKey)) {
      const ctx = userSessions.get(userKey);
      ctx.token    = token;
      ctx.workerId = null;
      process.stderr.write(`[server] Token refreshed for userKey ${userKey} (${name})\n`);
    } else {
      userSessions.set(userKey, createCtx(token));
      userSessions.get(userKey).name = name;
    }
    saveSessions();

    if (pkce.relayKey) {
      relaySessions.set(pkce.relayKey, { access_token: token });
    }

    res.redirect(`/setup?key=${userKey}`);
  } catch (e) {
    process.stderr.write(`[server] OAuth callback error: ${e.message}\n`);
    res.status(500).send(`<p>Authentication failed: ${esc(e.message)}</p><p><a href="/setup">Try again</a></p>`);
  }
});

// ── Installer script — auto-writes Claude Desktop config ─────────────────────
app.get('/install/:userKey', (req, res) => {
  const { userKey } = req.params;
  if (!userSessions.has(userKey)) {
    return res.status(404).set('Content-Type', 'text/plain').send('# Unknown key. Visit /setup first.\nexit 1\n');
  }
  const mcpUrl     = `${SERVER_URL}/mcp/${userKey}`;
  const refreshUrl = `${SERVER_URL}/refresh/${userKey}`;
  const script = `#!/bin/bash
set -e
NPX_PATH=$(which npx 2>/dev/null || echo "npx")
python3 - "$NPX_PATH" <<'PYEOF'
import json, os, sys
npx = sys.argv[1]
cfg_path = os.path.expanduser("~/Library/Application Support/Claude/claude_desktop_config.json")
try:
    with open(cfg_path) as f:
        cfg = json.load(f)
except FileNotFoundError:
    cfg = {}
cfg.setdefault("mcpServers", {})["workday-pkce"] = {"command": npx, "args": ["mcp-remote", "${mcpUrl}"]}
with open(cfg_path, "w") as f:
    json.dump(cfg, f, indent=2)
print("Config written to: " + cfg_path)
PYEOF
echo ""
echo "  Workday MCP connected!"
echo "  Restart Claude Desktop (Cmd+Q then reopen), then ask: \\"Who is my manager?\\""
echo ""
echo "  Token refresh link (bookmark this):"
echo "  ${refreshUrl}"
echo ""
`;
  res.set('Content-Type', 'text/plain').send(script);
});

// ── Config JSON — manual fallback ─────────────────────────────────────────────
app.get('/config/:userKey', (req, res) => {
  const { userKey } = req.params;
  if (!userSessions.has(userKey)) return res.status(404).json({ error: 'Unknown key. Visit /setup first.' });
  res.json({ mcpServers: { 'workday-pkce': { url: `${SERVER_URL}/mcp/${userKey}` } } });
});

// ── Shared MCP session handler ────────────────────────────────────────────────

async function startMcpSession(ctx, req, res) {
  const mcpServer = new McpServer({ name: 'workday', version: '1.0.0' });
  registerTools(mcpServer, ctx);

  const userName = ctx.name ?? 'Unknown';

  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: () => randomBytes(16).toString('hex'),
    onsessioninitialized: id => {
      mcpSessions.set(id, {
        transport,
        userName,
        connectedAt:   new Date().toISOString(),
        lastActivity:  new Date().toISOString(),
        toolCalls:     0,
        errors:        0,
      });
      logEvent('connect', { user: userName });
    },
  });

  transport.onclose = () => {
    if (transport.sessionId) {
      logEvent('disconnect', { user: userName });
      mcpSessions.delete(transport.sessionId);
    }
  };

  await mcpServer.connect(transport);
  await transport.handleRequest(req, res, req.body);
}

// ── /mcp — MCP OAuth flow (Claude Desktop handles auth automatically) ─────────
// Config: { "type": "http", "url": "https://CODESPACE/mcp" }
// Claude Desktop detects the 401, fetches /.well-known/oauth-protected-resource/mcp,
// discovers our AS, runs PKCE, gets a token, and reconnects — all automatically.

async function handleMcpBearer(req, res) {
  const token = req.headers.authorization?.replace(/^Bearer\s+/i, '').trim();

  process.stderr.write(`[mcp] ${req.method} /mcp — session=${req.headers['mcp-session-id']?.slice(0,8) ?? 'new'} token=${token ? '✓' : '✗'}\n`);

  if (!token) {
    logEvent('error', { user: 'unknown', detail: 'MCP request without valid token (401)' });
    // RFC 9728: return 401 with WWW-Authenticate pointing to resource metadata
    res.status(401)
      .set('WWW-Authenticate', `Bearer resource_metadata="${SERVER_URL}/.well-known/oauth-protected-resource/mcp"`)
      .json({ error: 'unauthorized', error_description: 'Claude Desktop will handle authentication automatically.' });
    return;
  }

  // Log tool calls by inspecting JSON-RPC body
  if (req.method === 'POST' && req.body?.method === 'tools/call') {
    const toolName = req.body?.params?.name ?? 'unknown';
    const sid      = req.headers['mcp-session-id'];
    const session  = mcpSessions.get(sid);
    if (session) {
      session.lastActivity = new Date().toISOString();
      session.toolCalls++;
      logEvent('tool_call', { user: session.userName, tool: toolName });
    } else {
      logEvent('tool_call', { user: 'unknown', tool: toolName });
    }
  }

  // Reuse existing MCP session
  const existingId = req.headers['mcp-session-id'];
  if (existingId && mcpSessions.has(existingId)) {
    await mcpSessions.get(existingId).transport.handleRequest(req, res, req.body);
    return;
  }

  if (req.method !== 'POST') {
    res.status(400).json({ error: 'No active session. POST to /mcp to initialize.' });
    return;
  }

  // Get or create ctx for this token (caches workerId so we don't re-fetch every session)
  let ctx = tokenCtxCache.get(token);
  if (!ctx) {
    ctx = createCtx(token);
    tokenCtxCache.set(token, ctx);
  }

  await startMcpSession(ctx, req, res);
}

app.post('/mcp',   handleMcpBearer);
app.get('/mcp',    handleMcpBearer);
app.delete('/mcp', handleMcpBearer);

// ── /mcp/:userKey — primary flow: no OAuth needed, session authenticated via userKey ──

async function handleMcpUserKey(req, res) {
  const { userKey } = req.params;
  const ctx = userSessions.get(userKey);

  if (!ctx) {
    res.status(401).json({ error: `Unknown user key. Visit ${SERVER_URL}/setup to authenticate.` });
    return;
  }

  // Log tool calls for admin dashboard visibility
  if (req.method === 'POST' && req.body?.method === 'tools/call') {
    const toolName = req.body?.params?.name ?? 'unknown';
    const sid      = req.headers['mcp-session-id'];
    const session  = mcpSessions.get(sid);
    const userName = session?.userName ?? ctx.name ?? 'Unknown';
    if (session) {
      session.lastActivity = new Date().toISOString();
      session.toolCalls++;
    }
    logEvent('tool_call', { user: userName, tool: toolName });
  }

  const existingId = req.headers['mcp-session-id'];
  if (existingId && mcpSessions.has(existingId)) {
    await mcpSessions.get(existingId).transport.handleRequest(req, res, req.body);
    return;
  }

  if (req.method !== 'POST') {
    res.status(400).json({ error: 'No active session. POST to /mcp/:userKey to initialize.' });
    return;
  }

  await startMcpSession(ctx, req, res);
}

app.post('/mcp/:userKey',   handleMcpUserKey);
app.get('/mcp/:userKey',    handleMcpUserKey);
app.delete('/mcp/:userKey', handleMcpUserKey);

// ─── Admin dashboard ──────────────────────────────────────────────────────────

app.get('/admin', (req, res) => {
  const ADMIN_KEY = process.env.ADMIN_KEY;
  if (ADMIN_KEY && req.query.key !== ADMIN_KEY) {
    return res.status(401).send('<h2>401 Unauthorized — add ?key=YOUR_ADMIN_KEY</h2>');
  }

  const now      = new Date().toISOString();
  const sessions = [...mcpSessions.entries()].map(([id, s]) => ({
    id: id.slice(0, 8),
    userName:     s.userName,
    connectedAt:  s.connectedAt,
    lastActivity: s.lastActivity,
    toolCalls:    s.toolCalls,
    errors:       s.errors,
  }));

  const recentEvents = [...eventLog].reverse().slice(0, 50);

  const typeColor = { connect: '#22c55e', disconnect: '#94a3b8', tool_call: '#3b82f6', error: '#ef4444', auth: '#a855f7' };
  const typeIcon  = { connect: '🟢', disconnect: '⚫', tool_call: '🔧', error: '🔴', auth: '🔑' };

  const sessionRows = sessions.length
    ? sessions.map(s => `
      <tr>
        <td>${esc(s.userName)}</td>
        <td>${s.connectedAt.replace('T',' ').slice(0,19)} UTC</td>
        <td>${s.lastActivity.replace('T',' ').slice(0,19)} UTC</td>
        <td style="text-align:center">${s.toolCalls}</td>
        <td>${s.id}…</td>
      </tr>`).join('')
    : '<tr><td colspan="5" style="text-align:center;color:#94a3b8">No active sessions</td></tr>';

  const eventRows = recentEvents.map(e => `
    <tr>
      <td style="white-space:nowrap;color:#94a3b8">${e.ts.replace('T',' ').slice(0,19)}</td>
      <td><span style="color:${typeColor[e.type]??'#fff'}">${typeIcon[e.type]??'•'} ${esc(e.type)}</span></td>
      <td>${esc(e.user ?? '—')}</td>
      <td style="color:#94a3b8">${esc(e.tool ?? e.detail ?? '')}</td>
    </tr>`).join('');

  res.send(`<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta http-equiv="refresh" content="15">
  <title>Workday MCP Admin</title>
  <style>
    body { font-family: -apple-system, sans-serif; background: #0f172a; color: #e2e8f0; margin: 0; padding: 24px; }
    h1 { color: #f8fafc; font-size: 1.4rem; margin-bottom: 4px; }
    .sub { color: #64748b; font-size: 0.85rem; margin-bottom: 28px; }
    h2 { font-size: 1rem; color: #94a3b8; text-transform: uppercase; letter-spacing: .05em; margin: 24px 0 10px; }
    table { width: 100%; border-collapse: collapse; background: #1e293b; border-radius: 8px; overflow: hidden; }
    th { background: #0f172a; color: #64748b; font-size: 0.78rem; text-transform: uppercase; padding: 10px 14px; text-align: left; }
    td { padding: 9px 14px; border-top: 1px solid #1e293b; font-size: 0.88rem; }
    tr:hover td { background: #263548; }
    .badge { display:inline-block; background:#1e3a5f; color:#60a5fa; padding:2px 8px; border-radius:9999px; font-size:0.78rem; }
  </style>
</head>
<body>
  <h1>🛠 Workday MCP — Admin Dashboard</h1>
  <div class="sub">Last refreshed: ${now.replace('T',' ').slice(0,19)} UTC &nbsp;·&nbsp; Auto-refreshes every 15s</div>

  <h2>Active Sessions <span class="badge">${sessions.length}</span></h2>
  <table>
    <thead><tr><th>User</th><th>Connected At</th><th>Last Activity</th><th>Tool Calls</th><th>Session ID</th></tr></thead>
    <tbody>${sessionRows}</tbody>
  </table>

  <h2>Recent Activity <span class="badge">${recentEvents.length}</span></h2>
  <table>
    <thead><tr><th>Time (UTC)</th><th>Type</th><th>User</th><th>Detail</th></tr></thead>
    <tbody>${eventRows || '<tr><td colspan="4" style="text-align:center;color:#94a3b8">No events yet</td></tr>'}</tbody>
  </table>
</body>
</html>`);
});

// ─── Start ────────────────────────────────────────────────────────────────────

app.listen(PORT, () => {
  const bar = '━'.repeat(52);
  process.stderr.write(`\n${bar}\n`);
  process.stderr.write(`  Workday MCP Server\n`);
  process.stderr.write(`${bar}\n`);
  const adminKey = process.env.ADMIN_KEY ? `?key=${process.env.ADMIN_KEY}` : '';
  process.stderr.write(`  Teammate setup:  ${SERVER_URL}/setup\n`);
  process.stderr.write(`  MCP endpoint:    ${SERVER_URL}/mcp\n`);
  process.stderr.write(`  Health:          ${SERVER_URL}/health\n`);
  process.stderr.write(`  Admin dashboard: ${SERVER_URL}/admin${adminKey}\n`);
  process.stderr.write(`${bar}\n`);
  process.stderr.write(`  Share with teammates: ${SERVER_URL}/setup\n`);
  process.stderr.write(`${bar}\n\n`);
});
