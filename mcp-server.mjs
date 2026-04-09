#!/usr/bin/env node
/**
 * Workday MCP Server — with automatic PKCE auth relay
 *
 * Token flow (fully automatic, no copy-paste needed):
 *   1. Claude calls authenticate_workday
 *   2. MCP server opens browser → Codespace landing page (?session=KEY)
 *   3. User signs in with Workday credentials
 *   4. Codespace stores token under KEY
 *   5. MCP server polls GET /session/KEY every 2s → receives token
 *   6. All Workday tools are now ready
 *
 * Config required in claude_desktop_config.json env block:
 *   WORKDAY_TENANT_ID, WORKDAY_BASE_URL, WORKDAY_POC_URL
 *
 * Optional (skip auth step if already have a token):
 *   WORKDAY_ACCESS_TOKEN
 */

import { McpServer }           from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z }                   from 'zod';
import axios                   from 'axios';
import { randomBytes }         from 'crypto';
import open                    from 'open';

// ─── Config ───────────────────────────────────────────────────────────────────

const {
  WORKDAY_BASE_URL,
  WORKDAY_TENANT_ID,
  WORKDAY_POC_URL,
} = process.env;

const missing = ['WORKDAY_BASE_URL', 'WORKDAY_TENANT_ID']
  .filter(k => !process.env[k]);

if (missing.length) {
  process.stderr.write(`[workday-mcp] Missing config: ${missing.join(', ')}\n`);
  process.exit(1);
}

// API base URLs — each Workday API family has its own versioned path
const BASE          = `${WORKDAY_BASE_URL}/ccx/api/v1/${WORKDAY_TENANT_ID}`;                  // core workers (staffing)
const BASE_ABSENCE  = `${WORKDAY_BASE_URL}/ccx/api/absenceManagement/v4/${WORKDAY_TENANT_ID}`; // time off, balances, leaves
const BASE_BP       = `${WORKDAY_BASE_URL}/ccx/api/businessProcess/v1/${WORKDAY_TENANT_ID}`;   // inbox, approvals, event steps
const BASE_STAFFING     = `${WORKDAY_BASE_URL}/ccx/api/staffing/v7/${WORKDAY_TENANT_ID}`;                       // org chart, supervisory orgs, job changes
const BASE_COMMON       = `${WORKDAY_BASE_URL}/ccx/api/common/v1/${WORKDAY_TENANT_ID}`;                        // worker orgs, pay slips, direct reports
const BASE_COMPENSATION = `${WORKDAY_BASE_URL}/ccx/api/compensation/v3/${WORKDAY_TENANT_ID}`;                  // compensation data
const BASE_BENEFITS     = `${WORKDAY_BASE_URL}/ccx/api/benefitEnrollmentEventOfferings/v1/${WORKDAY_TENANT_ID}`; // benefit elections
const BASE_PAYROLL      = `${WORKDAY_BASE_URL}/ccx/api/payroll/v2/${WORKDAY_TENANT_ID}`;                        // pay groups
const SOAP_INTEGRATIONS = `${WORKDAY_BASE_URL}/ccx/service/${WORKDAY_TENANT_ID}/Integrations/v46.0`;            // Approve/Deny BP, Get_References
const POC_URL      = (WORKDAY_POC_URL || '').replace(/\/$/, '');

// Token — can be seeded from config, or obtained dynamically via authenticate_workday
let accessToken = process.env.WORKDAY_ACCESS_TOKEN || null;
let myWorkerId  = null; // cached after first profile fetch
let genUIEnabled = true; // toggle with set_gen_ui tool during demo

process.stderr.write(`[workday-mcp] Starting — base: ${BASE}\n`);
process.stderr.write(accessToken
  ? `[workday-mcp] Token pre-loaded from config\n`
  : `[workday-mcp] No token — call authenticate_workday to sign in\n`);

// ─── Helpers ──────────────────────────────────────────────────────────────────

let backgroundAuthPromise = null; // resolves when user completes browser login

function authHeaders() {
  return { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' };
}

function handleAxiosError(e) {
  if (e.response?.status === 401) {
    accessToken = null;
    myWorkerId  = null;
    process.stderr.write('[workday-mcp] Token expired — call authenticate_workday to re-authenticate\n');
  }
  return { ok: false, status: e.response?.status, error: e.response?.data ?? e.message };
}

async function wd(path, base = BASE) {
  if (!accessToken) return { ok: false, status: 401, error: 'Not authenticated. Call authenticate_workday first.' };
  const url = `${base}${path}`;
  process.stderr.write(`[workday-mcp] GET ${url}\n`);
  try {
    const r = await axios.get(url, { headers: authHeaders() });
    process.stderr.write(`[workday-mcp] → ${r.status}\n`);
    return { ok: true, status: r.status, data: r.data };
  } catch (e) {
    process.stderr.write(`[workday-mcp] → ERROR ${e.response?.status}: ${JSON.stringify(e.response?.data)}\n`);
    return handleAxiosError(e);
  }
}

async function wdPost(path, body, base = BASE) {
  if (!accessToken) return { ok: false, status: 401, error: 'Not authenticated. Call authenticate_workday first.' };
  const url = `${base}${path}`;
  process.stderr.write(`[workday-mcp] POST ${url}\n`);
  try {
    const r = await axios.post(url, body, { headers: authHeaders() });
    process.stderr.write(`[workday-mcp] → ${r.status}\n`);
    return { ok: true, status: r.status, data: r.data };
  } catch (e) {
    process.stderr.write(`[workday-mcp] → ERROR ${e.response?.status}: ${JSON.stringify(e.response?.data)}\n`);
    return handleAxiosError(e);
  }
}

async function wdPut(path, body, base = BASE) {
  if (!accessToken) return { ok: false, status: 401, error: 'Not authenticated. Call authenticate_workday first.' };
  const url = `${base}${path}`;
  process.stderr.write(`[workday-mcp] PUT ${url}\n`);
  try {
    const r = await axios.put(url, body, { headers: authHeaders() });
    process.stderr.write(`[workday-mcp] → ${r.status}\n`);
    return { ok: true, status: r.status, data: r.data };
  } catch (e) {
    process.stderr.write(`[workday-mcp] → ERROR ${e.response?.status}: ${JSON.stringify(e.response?.data)}\n`);
    return handleAxiosError(e);
  }
}

// Get current user's Worker ID — cached after first call
async function getMyId() {
  if (myWorkerId) return myWorkerId;
  const r = await wd('/workers/me');
  if (r.ok && r.data?.id) myWorkerId = r.data.id;
  return myWorkerId;
}

// ─── Shared Get_Workers SOAP helper ───────────────────────────────────────────

async function wdGetWorkers(wid, inclusions = {}) {
  if (!accessToken) throw new Error('Not authenticated. Call authenticate_workday first.');
  const inc = {
    personalInfo: false, employmentInfo: false, compensation: false,
    organizations: false, benefitEnrollments: false, benefitEligibility: false,
    relatedPersons: false, managementChain: false, roles: false,
    ...inclusions,
  };
  const soapUrl = `${WORKDAY_BASE_URL}/ccx/service/${WORKDAY_TENANT_ID}/Human_Resources/v44.0`;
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
  process.stderr.write(`[workday-mcp] SOAP Get_Workers → ${soapUrl} inclusions=${JSON.stringify(inc)}\n`);
  const r = await axios.post(soapUrl, xml, {
    headers: {
      'Authorization': `Bearer ${accessToken}`,
      'Content-Type':  'text/xml; charset=utf-8',
      'SOAPAction':    'urn:com.workday/bsvc/Get_Workers',
    },
  });
  process.stderr.write(`[workday-mcp] SOAP Get_Workers → ${r.status}\n`);
  return r.data; // raw XML string — callers parse what they need
}

// ─── XML parsers — extract structured data from Get_Workers response ───────────

function xmlAll(tag, src) {
  return [...src.matchAll(new RegExp(`<wd:${tag}>(.*?)</wd:${tag}>`, 'gs'))].map(m => m[1].trim());
}
function xmlFirst(tag, src) { return xmlAll(tag, src)[0] ?? null; }
function xmlIds(src) {
  const out = {};
  for (const [, type, val] of src.matchAll(/<wd:ID wd:type="([^"]+)">([^<]+)<\/wd:ID>/g)) out[type] = val;
  return out;
}
// Get the wd:Descriptor attribute from a reference element (human-readable label)
function xmlDescriptor(refTag, src) {
  const m = src.match(new RegExp(`<wd:${refTag}[^>]*wd:Descriptor="([^"]+)"`, 's'));
  return m ? m[1] : null;
}
// Decode XML entities and resolve raw internal IDs to human-readable names
function friendly(id, descriptor) {
  const decoded = (id ?? '').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"');
  // Raw internal IDs look like SOMETHING-3-12 or 32-char hex strings — prefer descriptor
  if (!decoded || /[-]\d+[-]\d+/.test(decoded) || /^[0-9a-f]{32,}$/.test(decoded)) {
    return descriptor ?? decoded ?? null;
  }
  return decoded;
}
function dec(str) {
  if (!str) return str;
  return str.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"');
}

function parseBenefits(xml) {
  const healthCare = [];
  for (const block of xmlAll('Health_Care_Period_Data', xml)) {
    for (const cov of xmlAll('Health_Care_Coverage_Data', block)) {
      const ids = xmlIds(cov);
      healthCare.push({
        type:          friendly(ids['Benefit_Coverage_Type_ID'], xmlDescriptor('Benefit_Coverage_Type_Reference', cov)),
        coverageTarget: ids['Health_Care_Coverage_Target_ID'] ?? null,
        provider:      xmlFirst('Benefit_Provider_Name', cov),
        since:         xmlFirst('Coverage_Begin_Date', cov),
      });
    }
  }

  // HSA
  const hsaBlock = xmlFirst('Health_Savings_Account_Period_Data', xml);
  const hsa = hsaBlock ? (() => {
    const covs = xmlAll('Health_Savings_Account_Coverage_Data', hsaBlock);
    const ids   = covs.length ? xmlIds(covs[0]) : {};
    return {
      planName:           dec(xmlDescriptor('Health_Savings_Account_Plan_Reference', hsaBlock) ?? ids['Health_Savings_Account_Plan_ID']),
      annualContribution: xmlFirst('Annual_Contribution_Amount', hsaBlock),
      goal:               xmlAll('Goal_Amount', hsaBlock)[0] ?? null,
      provider:           xmlFirst('Benefit_Provider_Name', hsaBlock),
    };
  })() : null;

  // FSA / Spending Accounts
  const fsaBlock = xmlFirst('Spending_Account_Period_Data', xml);
  const fsa = fsaBlock ? (() => {
    const ids = xmlIds(fsaBlock);
    return {
      planName:           dec(xmlDescriptor('Spending_Account_Plan_Reference', fsaBlock) ?? ids['Spending_Account_Plan_ID']),
      annualContribution: xmlFirst('Annual_Contribution_Amount', fsaBlock),
      coverageType:       friendly(ids['Benefit_Coverage_Type_ID'], xmlDescriptor('Benefit_Coverage_Type_Reference', fsaBlock)),
    };
  })() : null;

  // Insurance
  const insurance = [];
  for (const block of xmlAll('Insurance_Period_Data', xml)) {
    for (const cov of xmlAll('Insurance_Coverage_Data', block)) {
      const ids = xmlIds(cov);
      insurance.push({
        planName:     dec(friendly(ids['Insurance_Coverage_Plan_ID'], xmlDescriptor('Benefit_Plan_Reference', cov) ?? xmlDescriptor('Insurance_Coverage_Plan_Reference', cov))),
        coverageType: friendly(ids['Benefit_Coverage_Type_ID'], xmlDescriptor('Benefit_Coverage_Type_Reference', cov)),
        target:       ids['Insurance_Coverage_Target_ID'] ?? null,
        volume:       xmlFirst('Volume', cov),
      });
    }
  }

  // Retirement / 401k
  const retirement = [];
  for (const block of xmlAll('Retirement_Savings_Period_Data', xml)) {
    for (const cov of xmlAll('Retirement_Savings_Coverage_Data', block)) {
      const ids = xmlIds(cov);
      retirement.push({
        planName:        dec(friendly(ids['Defined_Contribution_Plan_ID'], xmlDescriptor('Defined_Contribution_Plan_Reference', cov))),
        provider:        xmlFirst('Benefit_Provider_Name', cov),
        contributionPct: xmlFirst('Election_Percentage', cov),
        annualAmount:    xmlFirst('Annual_Contribution_Amount', cov),
      });
    }
  }

  // Additional benefits (commuter, EAP, etc.)
  const additional = [];
  for (const block of xmlAll('Additional_Benefits_Period_Data', xml)) {
    for (const cov of xmlAll('Additional_Benefits_Coverage_Data', block)) {
      const ids = xmlIds(cov);
      additional.push({
        planName:     dec(friendly(ids['Additional_Benefits_Plan_ID'], xmlDescriptor('Additional_Benefits_Plan_Reference', cov))),
        coverageType: friendly(ids['Benefit_Coverage_Type_ID'], xmlDescriptor('Benefit_Coverage_Type_Reference', cov)),
        provider:     xmlFirst('Benefit_Provider_Name', cov),
      });
    }
  }

  // Dependents
  const seen = new Set();
  const dependents = [];
  for (const dep of xmlAll('Related_Person_Data', xml)) {
    const fn  = xmlFirst('First_Name', dep);
    const ln  = xmlFirst('Last_Name', dep);
    const dob = xmlFirst('Birth_Date', dep);
    const ids = xmlIds(dep);
    const key = `${fn}|${ln}`;
    if (!seen.has(key)) {
      seen.add(key);
      dependents.push({ firstName: fn, lastName: ln, dob, relationship: ids['Related_Person_Relationship_ID'] ?? null });
    }
  }

  return { healthCare, hsa, fsa, insurance, retirement, additional, dependents };
}

function parseCompensation(xml) {
  const compBlock = xmlFirst('Compensation_Data', xml) ?? xml;
  const salaryBlock = xmlFirst('Salary_and_Hourly_Data', compBlock) ?? compBlock;
  return {
    effectiveDate: xmlFirst('Compensation_Effective_Date', compBlock),
    amount:        xmlFirst('Amount', salaryBlock),
    currency:      xmlIds(salaryBlock)['Currency_ID'],
    frequency:     xmlIds(salaryBlock)['Frequency_ID'],
    grade:         xmlIds(compBlock)['Compensation_Grade_ID'],
    gradeProfile:  xmlIds(compBlock)['Compensation_Grade_Profile_ID'],
    package:       xmlIds(compBlock)['Compensation_Package_ID'],
  };
}

function parseEmployment(xml) {
  const empBlock = xmlFirst('Employment_Data', xml) ?? xml;
  const jobBlock = xmlFirst('Worker_Job_Data', empBlock) ?? empBlock;
  const siteBlock = xmlFirst('Business_Site_Summary_Data', jobBlock);
  return {
    hireDate:              xmlFirst('Hire_Date', empBlock) ?? xmlFirst('Original_Hire_Date', empBlock),
    continuousServiceDate: xmlFirst('Continuous_Service_Date', empBlock),
    jobTitle:              xmlFirst('Business_Title', jobBlock),
    jobProfile:            xmlFirst('Job_Profile_Name', jobBlock),
    managementLevel:       xmlIds(jobBlock)['Management_Level_ID'],
    employeeType:          xmlIds(jobBlock)['Employee_Type_ID'],
    timeType:              xmlIds(jobBlock)['Position_Time_Type_ID'],
    location:              siteBlock ? xmlFirst('Name', siteBlock) : null,
    employeeId:            xmlFirst('Worker_ID', xml) ?? xmlIds(xml)['Employee_ID'],
  };
}

// ─── Response formatters — human-readable text for Claude to present ──────────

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

function formatEmployment(emp) {
  const lines = [
    `Job Title:    ${emp.jobTitle ?? 'N/A'}`,
    `Job Profile:  ${emp.jobProfile ?? 'N/A'}`,
    `Level:        ${(emp.managementLevel ?? '').replace(/_/g, ' ')}`,
    `Type:         ${emp.employeeType ?? 'N/A'} · ${(emp.timeType ?? '').replace(/_/g, '-')}`,
    `Location:     ${emp.location ?? 'N/A'}`,
    `Employee ID:  ${emp.employeeId ?? 'N/A'}`,
    `Hire Date:    ${emp.hireDate ?? 'N/A'}${emp.hireDate ? ` (${tenureStr(emp.hireDate)} at Lyft)` : ''}`,
    emp.continuousServiceDate !== emp.hireDate && emp.continuousServiceDate
      ? `Service Date: ${emp.continuousServiceDate}` : null,
  ].filter(Boolean);
  return lines.join('\n');
}

function formatCompensation(comp) {
  const lines = [
    `Base Salary:  ${fmtMoney(comp.amount) ?? 'N/A'} ${comp.currency ?? ''} / ${comp.frequency ?? 'year'}`,
    `Grade:        ${comp.grade ?? 'N/A'}${comp.gradeProfile ? ` — ${comp.gradeProfile}` : ''}`,
    `Effective:    ${comp.effectiveDate ?? 'N/A'}`,
    comp.package ? `Package:      ${comp.package.replace(/_/g, ' ')}` : null,
  ].filter(Boolean);
  return lines.join('\n');
}

function formatBenefits(b) {
  const sections = [];

  if (b.healthCare?.length) {
    sections.push('HEALTH COVERAGE');
    b.healthCare.forEach(h => {
      sections.push(`  • ${h.type ?? 'Plan'} — ${h.provider} | ${h.coverageTarget} | since ${h.since}`);
    });
  }

  if (b.hsa) {
    sections.push('\nHSA');
    sections.push(`  Plan:         ${b.hsa.planName ?? 'N/A'}`);
    sections.push(`  Annual:       ${fmtMoney(b.hsa.annualContribution)}`);
    if (b.hsa.goal) sections.push(`  Goal:         ${fmtMoney(b.hsa.goal)}`);
    sections.push(`  Provider:     ${b.hsa.provider}`);
  }

  if (b.fsa) {
    sections.push('\nFSA / SPENDING ACCOUNT');
    sections.push(`  Plan:         ${b.fsa.planName ?? 'N/A'}`);
    sections.push(`  Annual:       ${fmtMoney(b.fsa.annualContribution)}`);
  }

  if (b.retirement?.length) {
    sections.push('\nRETIREMENT / 401(k)');
    b.retirement.forEach(r => {
      const pct = r.contributionPct && r.contributionPct !== '0' ? ` | ${r.contributionPct}% contribution` : ' | contribution not set';
      sections.push(`  • ${r.planName ?? 'Plan'} via ${r.provider}${pct}`);
    });
  }

  if (b.insurance?.length) {
    sections.push('\nINSURANCE');
    b.insurance.forEach(i => {
      const vol = i.volume ? ` | ${fmtMoney(i.volume)} coverage` : '';
      sections.push(`  • ${i.planName ?? i.coverageType ?? 'Plan'} — ${i.target}${vol}`);
    });
  }

  if (b.additional?.length) {
    sections.push('\nADDITIONAL BENEFITS');
    b.additional.forEach(a => {
      sections.push(`  • ${a.planName}${a.provider ? ` (${a.provider})` : ''}`);
    });
  }

  if (b.dependents?.length) {
    sections.push('\nDEPENDENTS ON PLAN');
    b.dependents.forEach(d => {
      sections.push(`  • ${d.firstName} ${d.lastName}${d.dob ? ` · DOB ${d.dob}` : ''}${d.relationship ? ` · ${d.relationship}` : ''}`);
    });
  }

  return sections.join('\n');
}

function formatTotalRewards(comp, benefits) {
  // HTML version with eye-toggle on all money values
  const hsa = parseFloat(benefits.hsa?.annualContribution ?? 0);
  const fsa = parseFloat(benefits.fsa?.annualContribution ?? 0);

  function maskedMoney(val, id) {
    if (!val) return 'N/A';
    return `<span class="hidden-val" id="${id}">${fmtMoney(val)}</span>
            <button class="toggle-btn" onclick="toggleVal('${id}')" title="Show/hide">👁️</button>`;
  }

  const compSection = `
    <div class="tr-section">
      <div class="tr-title">💼 Base Compensation</div>
      <div class="tr-row"><span>Base Salary</span><span>${maskedMoney(comp.amount, 'tr_salary')} ${comp.currency ?? ''} / ${comp.frequency ?? 'year'}</span></div>
      <div class="tr-row"><span>Grade</span><span>${comp.grade ?? 'N/A'}${comp.gradeProfile ? ` — ${comp.gradeProfile}` : ''}</span></div>
      <div class="tr-row"><span>Effective</span><span>${comp.effectiveDate ?? 'N/A'}</span></div>
    </div>`;

  const savingsSection = (hsa || fsa) ? `
    <div class="tr-section">
      <div class="tr-title">💰 Savings Accounts</div>
      ${benefits.hsa ? `<div class="tr-row"><span>HSA Annual</span><span>${maskedMoney(hsa, 'tr_hsa')} (${benefits.hsa.provider ?? ''})</span></div>` : '<div class="tr-row muted">HSA: not enrolled</div>'}
      ${benefits.fsa ? `<div class="tr-row"><span>FSA Annual</span><span>${maskedMoney(fsa, 'tr_fsa')} (${benefits.fsa.planName ?? ''})</span></div>` : ''}
    </div>` : '';

  const healthRows = (benefits.healthCare ?? []).map(h =>
    `<div class="tr-row"><span>${h.type ?? 'Plan'}</span><span class="tag">${h.provider} · ${h.coverageTarget}</span></div>`).join('');
  const healthSection = healthRows ? `<div class="tr-section"><div class="tr-title">🏥 Health Coverage</div>${healthRows}</div>` : '';

  const retRows = (benefits.retirement ?? []).map(r => {
    const pct = r.contributionPct && r.contributionPct !== '0' ? ` — ${r.contributionPct}% contribution` : '';
    return `<div class="tr-row"><span>${r.planName}</span><span class="tag">${r.provider}${pct}</span></div>`;
  }).join('');
  const retSection = retRows ? `<div class="tr-section"><div class="tr-title">📈 Retirement</div>${retRows}<div class="tr-note">401k managed at Fidelity · ESPP at Schwab</div></div>` : '';

  const insRows = (benefits.insurance ?? []).map(i =>
    `<div class="tr-row"><span>${i.planName ?? i.coverageType ?? 'Plan'}</span><span>${i.target ?? ''}${i.volume ? ` · ${maskedMoney(i.volume, 'ins_' + Math.random().toString(36).slice(2,6))} coverage` : ''}</span></div>`).join('');
  const insSection = insRows ? `<div class="tr-section"><div class="tr-title">🛡️ Insurance</div>${insRows}</div>` : '';

  const style = `<style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
           background: #f8f8fa; padding: 24px; font-size: 14px; color: #1a1a1a; }
    .tr-section { background: #fff; border-radius: 12px; padding: 16px 20px; margin-bottom: 12px;
                  box-shadow: 0 1px 4px rgba(0,0,0,0.07); }
    .tr-title { font-size: 11px; font-weight: 700; text-transform: uppercase;
                letter-spacing: 0.5px; color: #ff00bf; margin-bottom: 12px; }
    .tr-row { display: flex; justify-content: space-between; align-items: center;
              padding: 7px 0; border-bottom: 1px solid #f5f5f7; font-size: 13px; }
    .tr-row:last-child { border-bottom: none; }
    .tr-row.muted { color: #aaa; }
    .tr-note { font-size: 11px; color: #aaa; margin-top: 8px; }
    .tag { background: #f0f0f4; color: #555; font-size: 11px; padding: 2px 8px; border-radius: 20px; }
    .hidden-val { filter: blur(6px); user-select: none; transition: filter 0.2s; cursor: pointer; }
    .hidden-val:hover { filter: blur(0); }
    .toggle-btn { background: none; border: none; cursor: pointer; font-size: 16px;
                  padding: 0 2px; vertical-align: middle; opacity: 0.5; }
    .toggle-btn:hover { opacity: 1; }
  </style>
  <script>
  function toggleVal(id) {
    document.getElementById(id)?.classList.toggle('hidden-val');
  }
  </script>`;

  return `<!DOCTYPE html><html><head><meta charset="utf-8">${style}</head><body>
    <h2 style="font-size:18px;font-weight:700;margin-bottom:20px;">Total Rewards</h2>
    ${compSection}${savingsSection}${healthSection}${retSection}${insSection}
    <div style="font-size:11px;color:#aaa;margin-top:8px;">RSU/equity and bonus targets not shown. Contact Total Rewards for full breakdown.</div>
  </body></html>`;
}

function formatManagerSnapshot(snapshots) {
  return snapshots.map(s => {
    if (s.error) return `${s.name ?? s.workerId}: Error — ${s.error}`;
    const tenure = s.hireDate ? ` (${tenureStr(s.hireDate)})` : '';
    return [
      `▸ ${s.name ?? s.workerId}`,
      `  Title:       ${s.jobTitle ?? 'N/A'} (${s.jobProfile ?? 'N/A'})`,
      `  Level:       ${(s.managementLevel ?? '').replace(/_/g, ' ')}`,
      `  Location:    ${s.location ?? 'N/A'}`,
      `  Tenure:      ${s.hireDate ?? 'N/A'}${tenure}`,
    ].join('\n');
  }).join('\n\n');
}

function formatInboxWithContext(items) {
  if (!items.length) return 'Your Workday inbox is empty — no pending action items.';
  return items.map((item, i) => {
    const ctx = item.requesterContext;
    const lines = [
      `[${i + 1}] ${item.task ?? item.subject ?? 'Inbox item'}`,
      `  ID:      ${item.id}`,
      item.overallProcess ? `  Process: ${item.overallProcess}` : null,
      item.stepType       ? `  Step:    ${item.stepType}` : null,
      item.due            ? `  Due:     ${item.due}` : null,
      ctx ? `  Who:     ${ctx.jobTitle ?? 'N/A'} · ${ctx.jobProfile ?? ''} · ${ctx.location ?? ''} · ${ctx.hireDate ? tenureStr(ctx.hireDate) + ' tenure' : ''}` : null,
    ].filter(Boolean);
    return lines.join('\n');
  }).join('\n\n');
}

function formatWorkerHistory(data) {
  const KEEP = ['hire', 'compensation change', 'equity grant', 'move worker',
    'title change', 'promotion', 'assign organizations', 'job change', 'onboarding'];
  const SKIP = ['contact change', 'id change', 'photo change', 'name change',
    'policy distribution', 'edit worker additional data', 'form i-9',
    'change beneficiary', 'dependent event', 'benefit change', 'open enrollment',
    'time away', 'reference letter'];

  const events = (data?.data ?? []).filter(e => {
    const d = (e.descriptor ?? '').toLowerCase();
    if (SKIP.some(s => d.includes(s))) return false;
    return KEEP.some(k => d.includes(k));
  });

  if (!events.length) return 'No career milestones found in history.';

  return events.map(e => {
    const date = (e.effective ?? e.initiated ?? '').slice(0, 10);
    const initiator = e.initiator?.descriptor ? ` (by ${e.initiator.descriptor})` : '';
    return `${date}  ${e.descriptor}${initiator}`;
  }).join('\n');
}

// ──────────────────────────────────────────────────────────────────────────────
// HTML artifact formatters — returned as text/html so Claude renders them
// ──────────────────────────────────────────────────────────────────────────────

// Returns the right content item — HTML artifact when Gen UI is on, plain text fallback when off
function htmlOrText(html, plainText) {
  if (!genUIEnabled || !html) return { type: 'text', text: plainText ?? html ?? '' };
  return { type: 'text', text: html };
}

function htmlWrap(title, body) {
  return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
         background: #f8f8fa; color: #1a1a1a; padding: 24px; font-size: 14px; }
  h2 { font-size: 18px; font-weight: 700; margin-bottom: 20px; color: #1a1a1a; }
  .lyft-pink { color: #ff00bf; }
</style>
</head>
<body>
<h2>${title}</h2>
${body}
</body>
</html>`;
}

function formatManagerSnapshotHTML(snapshots) {
  const isSingle = snapshots.length === 1;

  const cards = snapshots.map(s => {
    if (s.error) return `<div class="card error">⚠ ${s.name ?? s.workerId}: ${s.error}</div>`;
    const tenure = s.hireDate ? tenureStr(s.hireDate) : 'N/A';
    const level = (s.managementLevel ?? '').replace(/_/g, ' ');
    const initials = (s.name ?? '?').split(' ').map(w => w[0]).join('').slice(0, 2).toUpperCase();

    // IC level badge (feature 4)
    const icKey = resolveSweLevelFromWorkday(s.jobTitle, s.jobProfile, s.managementLevel);
    const icBadge = icKey ? `<span class="badge ic">🏷 ${icKey}</span>` : '';

    // 1:1 career angle for single-report view (feature 5)
    let careerSection = '';
    if (isSingle && icKey) {
      const curr = SWE_PATHWAY[icKey];
      const nextKey = curr.nextLevel;
      const nextData = nextKey ? SWE_PATHWAY[nextKey] : null;
      careerSection = `
      <div class="career-section">
        <div class="career-label">📍 Career Context for 1:1</div>
        <div class="career-row"><span class="career-key">Current Level:</span> <span class="career-val">${curr.title}</span></div>
        <div class="career-row"><span class="career-key">Theme:</span> <span class="career-val">${curr.tagline}</span></div>
        ${curr.advanceTimeline ? `<div class="career-row"><span class="career-key">Typical Timeline:</span> <span class="career-val">${curr.advanceTimeline}</span></div>` : ''}
        ${nextData ? `
        <div class="career-next-label">⬆️ To get to ${nextData.title}:</div>
        <ul class="career-list">${nextData.scope.slice(0, 3).map(sc => `<li>${sc}</li>`).join('')}</ul>
        ` : `<div class="career-next-label">🏆 At the top of the SWE ladder</div>`}
      </div>`;
    }

    return `
    <div class="card">
      <div class="avatar">${initials}</div>
      <div class="info">
        <div class="name">${s.name ?? s.workerId}</div>
        <div class="title">${s.jobTitle ?? 'N/A'}</div>
        <div class="meta">
          ${icBadge}
          <span class="badge">${level || 'N/A'}</span>
          <span class="badge">${s.location ?? 'N/A'}</span>
          <span class="badge tenure">⏱ ${tenure}</span>
        </div>
        <div class="sub">${s.jobProfile ?? ''}</div>
        ${careerSection}
        ${isSingle && s.feedback ? feedbackSignalCard(s.feedback) : ''}
      </div>
    </div>`;
  }).join('');

  const style = `<style>
    .cards { display: flex; flex-direction: column; gap: 12px; }
    .card { background: #fff; border-radius: 12px; padding: 16px; display: flex;
            align-items: flex-start; gap: 14px; box-shadow: 0 1px 4px rgba(0,0,0,0.08); }
    .card.error { border-left: 3px solid #ff4444; }
    .avatar { width: 44px; height: 44px; border-radius: 50%; background: #ff00bf;
              color: #fff; font-size: 16px; font-weight: 700; display: flex;
              align-items: center; justify-content: center; flex-shrink: 0; }
    .info { flex: 1; }
    .name { font-size: 15px; font-weight: 700; margin-bottom: 2px; }
    .title { font-size: 13px; color: #555; margin-bottom: 8px; }
    .meta { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 6px; }
    .badge { background: #f0f0f4; color: #444; font-size: 12px; padding: 2px 8px;
             border-radius: 20px; }
    .badge.tenure { background: #fff0f9; color: #cc0099; }
    .badge.ic { background: #ffe8fb; color: #aa0088; font-weight: 700; }
    .sub { font-size: 12px; color: #888; margin-bottom: 4px; }
    /* 1:1 career section */
    .career-section { margin-top: 12px; padding: 12px 14px; background: #f8f0ff;
                      border-radius: 10px; border-left: 3px solid #cc00aa; }
    .career-label { font-size: 11px; font-weight: 700; text-transform: uppercase;
                    letter-spacing: 0.4px; color: #cc0099; margin-bottom: 8px; }
    .career-row { display: flex; gap: 6px; font-size: 12px; margin-bottom: 4px; }
    .career-key { color: #888; flex-shrink: 0; min-width: 120px; }
    .career-val { color: #333; font-weight: 600; }
    .career-next-label { font-size: 12px; font-weight: 700; color: #cc0099; margin: 10px 0 5px; }
    .career-list { padding-left: 16px; }
    .career-list li { font-size: 12px; color: #555; margin-bottom: 4px; line-height: 1.4; }
  </style>`;

  const title = isSingle
    ? `1:1 Snapshot — ${snapshots[0].name ?? 'Direct Report'}`
    : `Team Snapshot (${snapshots.length} report${snapshots.length !== 1 ? 's' : ''})`;

  return htmlWrap(title, `${style}<div class="cards">${cards}</div>`);
}

function formatWorkerHistoryHTML(data) {
  const KEEP = ['hire', 'compensation change', 'equity grant', 'move worker',
    'title change', 'promotion', 'assign organizations', 'job change', 'onboarding'];
  const SKIP = ['contact change', 'id change', 'photo change', 'name change',
    'policy distribution', 'edit worker additional data', 'form i-9',
    'change beneficiary', 'dependent event', 'benefit change', 'open enrollment',
    'time away', 'reference letter'];

  const events = (data?.data ?? []).filter(e => {
    const d = (e.descriptor ?? '').toLowerCase();
    if (SKIP.some(s => d.includes(s))) return false;
    return KEEP.some(k => d.includes(k));
  });

  if (!events.length) return null;

  function eventColor(desc) {
    const d = desc.toLowerCase();
    if (d.includes('hire') || d.includes('onboarding')) return '#22c55e';
    if (d.includes('promotion')) return '#ff00bf';
    if (d.includes('equity')) return '#f59e0b';
    if (d.includes('compensation')) return '#3b82f6';
    if (d.includes('title')) return '#8b5cf6';
    return '#6b7280';
  }

  const items = events.map(e => {
    const date = (e.effective ?? e.initiated ?? '').slice(0, 10);
    const initiator = e.initiator?.descriptor ? `<span class="by">by ${e.initiator.descriptor}</span>` : '';
    const color = eventColor(e.descriptor ?? '');
    return `
    <div class="item">
      <div class="dot" style="background:${color}"></div>
      <div class="line"></div>
      <div class="content">
        <div class="event-title">${e.descriptor ?? 'Event'}</div>
        <div class="event-meta"><span class="date">${date}</span>${initiator}</div>
      </div>
    </div>`;
  }).join('');

  const style = `<style>
    .timeline { position: relative; padding-left: 8px; }
    .item { display: flex; align-items: flex-start; margin-bottom: 16px; position: relative; }
    .dot { width: 12px; height: 12px; border-radius: 50%; flex-shrink: 0; margin-top: 4px; z-index: 1; }
    .line { position: absolute; left: 5px; top: 16px; bottom: -16px; width: 2px; background: #e5e7eb; }
    .item:last-child .line { display: none; }
    .content { margin-left: 16px; background: #fff; border-radius: 8px; padding: 10px 14px;
               flex: 1; box-shadow: 0 1px 3px rgba(0,0,0,0.06); }
    .event-title { font-weight: 600; font-size: 13px; margin-bottom: 4px; }
    .event-meta { font-size: 12px; color: #888; display: flex; gap: 10px; }
    .date { font-weight: 500; color: #555; }
    .by { color: #aaa; }
  </style>`;

  return htmlWrap('Career Timeline', `${style}<div class="timeline">${items}</div>`);
}

function formatTimeOffBalanceHTML(data) {
  const items = data?.data ?? data?.balances ?? [];
  if (!items.length) return null;

  const cards = items.map(b => {
    const name = b.timeOffPlan?.descriptor ?? b.descriptor ?? 'Unknown';
    const balance = b.balance ?? b.quantity ?? 0;
    const unit = b.unitOfTime?.descriptor ?? 'days';
    const used = b.usedYTD ?? b.taken ?? null;
    const accrued = b.accruedYTD ?? null;
    return `
    <div class="bal-card">
      <div class="bal-name">${name}</div>
      <div class="bal-value">${balance} <span class="bal-unit">${unit}</span></div>
      ${used !== null ? `<div class="bal-sub">Used YTD: ${used} ${unit}</div>` : ''}
      ${accrued !== null ? `<div class="bal-sub">Accrued YTD: ${accrued} ${unit}</div>` : ''}
    </div>`;
  }).join('');

  const style = `<style>
    .bal-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(160px, 1fr)); gap: 14px; }
    .bal-card { background: #fff; border-radius: 12px; padding: 16px;
                box-shadow: 0 1px 4px rgba(0,0,0,0.08); border-top: 3px solid #ff00bf; }
    .bal-name { font-size: 12px; color: #666; margin-bottom: 8px; font-weight: 500; text-transform: uppercase; letter-spacing: 0.3px; }
    .bal-value { font-size: 28px; font-weight: 800; color: #1a1a1a; }
    .bal-unit { font-size: 14px; font-weight: 400; color: #888; }
    .bal-sub { font-size: 11px; color: #aaa; margin-top: 4px; }
  </style>`;

  return htmlWrap('Time Off Balances', `${style}<div class="bal-grid">${cards}</div>`);
}

function formatInboxHTML(items) {
  if (!items.length) return null;

  const rows = items.map((item, i) => {
    const ctx = item.requesterContext;
    const dueStr = item.due ? item.due.slice(0, 10) : null;
    const isOverdue = dueStr && new Date(dueStr) < new Date();
    const dueBadge = dueStr
      ? `<span class="badge ${isOverdue ? 'overdue' : 'due'}">Due ${dueStr}</span>`
      : '';
    const who = ctx ? [ctx.jobTitle, ctx.location, ctx.hireDate ? tenureStr(ctx.hireDate) + ' tenure' : null].filter(Boolean).join(' · ') : '';

    // Determine if this item is an approval action
    const taskLower = (item.task ?? item.stepType ?? '').toLowerCase();
    const isApproval = taskLower.includes('approv') || taskLower.includes('review') || taskLower.includes('sign off');
    const shortName = (item.task ?? item.subject ?? `item ${i + 1}`).replace(/['"]/g, '');

    const actionButtons = isApproval ? `
      <div class="action-row" id="actions-${i}">
        <button class="btn-approve" onclick="handleAction(${i}, 'approve', '${shortName.replace(/'/g, '')}')">✓ Approve</button>
        <button class="btn-deny"    onclick="handleAction(${i}, 'deny',    '${shortName.replace(/'/g, '')}')">✗ Deny</button>
      </div>
      <div class="confirm-msg" id="confirm-${i}" style="display:none"></div>` : '';

    return `
    <div class="inbox-item" id="item-${i}">
      <div class="inbox-num">${i + 1}</div>
      <div class="inbox-body">
        <div class="inbox-title">${item.task ?? item.subject ?? 'Inbox item'}</div>
        ${item.overallProcess ? `<div class="inbox-process">${item.overallProcess}</div>` : ''}
        ${who ? `<div class="inbox-who">${who}</div>` : ''}
        <div class="inbox-meta">
          ${item.stepType ? `<span class="badge step">${item.stepType}</span>` : ''}
          ${dueBadge}
          <span class="badge id">ID: ${item.id?.slice(0, 12)}…</span>
        </div>
        ${actionButtons}
      </div>
    </div>`;
  }).join('');

  return `<!DOCTYPE html><html><head><meta charset="utf-8"><style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
           background: #f8f8fa; padding: 24px; font-size: 14px; color: #1a1a1a; }
    h2 { font-size: 17px; font-weight: 800; margin-bottom: 16px; }
    .inbox-list { display: flex; flex-direction: column; gap: 10px; }
    .inbox-item { background: #fff; border-radius: 12px; padding: 14px 16px; display: flex;
                  gap: 12px; box-shadow: 0 1px 4px rgba(0,0,0,0.07);
                  transition: opacity 0.3s, border 0.3s; }
    .inbox-item.approved { border-left: 4px solid #22c55e; background: #f0fff4; }
    .inbox-item.denied   { border-left: 4px solid #ef4444; background: #fef2f2; opacity: 0.7; }
    .inbox-num { width: 28px; height: 28px; border-radius: 50%; background: #ff00bf; color: #fff;
                 font-size: 13px; font-weight: 700; display: flex; align-items: center;
                 justify-content: center; flex-shrink: 0; margin-top: 2px; }
    .inbox-item.approved .inbox-num { background: #22c55e; }
    .inbox-item.denied   .inbox-num { background: #ef4444; }
    .inbox-body { flex: 1; }
    .inbox-title { font-weight: 600; font-size: 14px; margin-bottom: 4px; }
    .inbox-process { font-size: 12px; color: #555; margin-bottom: 4px; }
    .inbox-who { font-size: 12px; color: #888; margin-bottom: 6px; }
    .inbox-meta { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 10px; }
    .badge { font-size: 11px; padding: 2px 8px; border-radius: 20px; }
    .badge.step { background: #eff6ff; color: #1d4ed8; }
    .badge.due { background: #f0fdf4; color: #15803d; }
    .badge.overdue { background: #fef2f2; color: #dc2626; }
    .badge.id { background: #f5f5f5; color: #999; }
    /* Action buttons */
    .action-row { display: flex; gap: 8px; margin-top: 4px; }
    .btn-approve, .btn-deny { border: none; border-radius: 8px; padding: 7px 18px;
                              font-size: 13px; font-weight: 600; cursor: pointer;
                              transition: transform 0.1s, opacity 0.2s; }
    .btn-approve { background: #22c55e; color: #fff; }
    .btn-deny    { background: #ef4444; color: #fff; }
    .btn-approve:hover { background: #16a34a; }
    .btn-deny:hover    { background: #dc2626; }
    .btn-approve:active, .btn-deny:active { transform: scale(0.96); }
    /* Confirm message */
    .confirm-msg { margin-top: 10px; padding: 10px 14px; border-radius: 8px;
                   font-size: 13px; font-weight: 500; line-height: 1.5; }
    .confirm-msg.approve { background: #dcfce7; color: #166534; border: 1px solid #bbf7d0; }
    .confirm-msg.deny    { background: #fee2e2; color: #991b1b; border: 1px solid #fecaca; }
  </style>
  <script>
    function handleAction(idx, action, taskName) {
      const item = document.getElementById('item-' + idx);
      const actRow = document.getElementById('actions-' + idx);
      const confirmEl = document.getElementById('confirm-' + idx);

      item.classList.add(action === 'approve' ? 'approved' : 'denied');
      actRow.style.display = 'none';

      const verb = action === 'approve' ? 'Approve' : 'Deny';
      const emoji = action === 'approve' ? '✅' : '❌';
      confirmEl.className = 'confirm-msg ' + action;
      confirmEl.innerHTML = emoji + ' To confirm, tell Claude:<br><strong>"${verb} item ' + (idx+1) + '"</strong>';
      confirmEl.style.display = 'block';
    }
  </script>
  </head><body>
    <h2>Workday Inbox (${items.length} item${items.length !== 1 ? 's' : ''})</h2>
    <div class="inbox-list">${rows}</div>
  </body></html>`;
}

function formatCompensationHTML(comp) {
  const id = `comp_${Math.random().toString(36).slice(2, 7)}`;
  return `<!DOCTYPE html>
<html><head><meta charset="utf-8"><style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
         background: #f8f8fa; padding: 24px; font-size: 14px; color: #1a1a1a; }
  .card { background: #fff; border-radius: 14px; padding: 20px 24px;
          box-shadow: 0 1px 4px rgba(0,0,0,0.08); max-width: 400px; }
  .card-title { font-size: 11px; font-weight: 700; text-transform: uppercase;
                letter-spacing: 0.5px; color: #ff00bf; margin-bottom: 16px; }
  .row { display: flex; justify-content: space-between; align-items: center;
         padding: 8px 0; border-bottom: 1px solid #f0f0f0; }
  .row:last-child { border-bottom: none; }
  .row-label { color: #666; font-size: 13px; }
  .row-val { font-weight: 600; font-size: 13px; }
  .hidden-val { filter: blur(6px); user-select: none; transition: filter 0.2s; cursor: pointer; }
  .hidden-val:hover { filter: blur(0); }
  .toggle-btn { background: none; border: none; cursor: pointer; font-size: 18px;
                padding: 0 4px; vertical-align: middle; opacity: 0.5; }
  .toggle-btn:hover { opacity: 1; }
  .comp-row { display: flex; align-items: center; gap: 8px; }
</style></head>
<body>
<div class="card">
  <div class="card-title">💼 Compensation</div>
  <div class="row">
    <span class="row-label">Base Salary</span>
    <span class="comp-row">
      <span class="row-val hidden-val" id="${id}_salary">${fmtMoney(comp.amount) ?? 'N/A'} ${comp.currency ?? ''} / ${comp.frequency ?? 'year'}</span>
      <button class="toggle-btn" onclick="toggleComp('${id}')" title="Show/hide">👁️</button>
    </span>
  </div>
  <div class="row">
    <span class="row-label">Grade</span>
    <span class="row-val">${comp.grade ?? 'N/A'}${comp.gradeProfile ? ` — ${comp.gradeProfile}` : ''}</span>
  </div>
  <div class="row">
    <span class="row-label">Effective Date</span>
    <span class="row-val">${comp.effectiveDate ?? 'N/A'}</span>
  </div>
  ${comp.package ? `<div class="row"><span class="row-label">Package</span><span class="row-val">${comp.package.replace(/_/g, ' ')}</span></div>` : ''}
</div>
<script>
function toggleComp(id) {
  const el = document.getElementById(id + '_salary');
  el.classList.toggle('hidden-val');
}
</script>
</body></html>`;
}

function formatBenefitsHTML(b) {
  function section(title, icon, content) {
    if (!content) return '';
    return `<div class="section"><div class="section-title">${icon} ${title}</div>${content}</div>`;
  }

  function pill(label, value, accent) {
    if (!value) return '';
    return `<div class="pill ${accent ? 'accent' : ''}"><span class="pill-label">${label}</span><span class="pill-val">${value}</span></div>`;
  }

  // Health Coverage
  const healthHTML = b.healthCare?.length ? b.healthCare.map(h => `
    <div class="benefit-row">
      <div class="b-name">${h.type ?? 'Plan'}</div>
      <div class="b-meta">
        <span class="tag">${h.provider ?? 'N/A'}</span>
        ${h.coverageTarget ? `<span class="tag">${h.coverageTarget}</span>` : ''}
        ${h.since ? `<span class="tag muted">since ${h.since}</span>` : ''}
      </div>
    </div>`).join('') : null;

  // HSA
  const hsaHTML = b.hsa ? `
    <div class="benefit-row">
      <div class="b-name">${b.hsa.planName ?? 'HSA'}</div>
      <div class="pills-row">
        ${pill('Annual', fmtMoney(b.hsa.annualContribution), true)}
        ${b.hsa.goal ? pill('Goal', fmtMoney(b.hsa.goal), false) : ''}
        ${pill('Provider', b.hsa.provider, false)}
      </div>
      <div class="b-note">💡 401k/ESPP are managed at Fidelity &amp; Schwab — not in Workday</div>
    </div>` : null;

  // FSA
  const fsaHTML = b.fsa ? `
    <div class="benefit-row">
      <div class="b-name">${b.fsa.planName ?? 'FSA'}</div>
      <div class="pills-row">
        ${pill('Annual', fmtMoney(b.fsa.annualContribution), true)}
        ${b.fsa.coverageType ? pill('Type', b.fsa.coverageType, false) : ''}
      </div>
    </div>` : null;

  // Insurance
  const insuranceHTML = b.insurance?.length ? b.insurance.map(i => `
    <div class="benefit-row">
      <div class="b-name">${i.planName ?? i.coverageType ?? 'Plan'}</div>
      <div class="b-meta">
        ${i.target ? `<span class="tag">${i.target}</span>` : ''}
        ${i.volume ? `<span class="tag accent-tag">${fmtMoney(i.volume)} coverage</span>` : ''}
      </div>
    </div>`).join('') : null;

  // Dependents
  const depsHTML = b.dependents?.length ? b.dependents.map(d => `
    <div class="benefit-row">
      <div class="b-name">${d.firstName ?? ''} ${d.lastName ?? ''}</div>
      <div class="b-meta">
        ${d.relationship ? `<span class="tag">${d.relationship}</span>` : ''}
        ${d.dob ? `<span class="tag muted">DOB ${d.dob}</span>` : ''}
      </div>
    </div>`).join('') : null;

  // Additional
  const addlHTML = b.additional?.length ? b.additional.map(a => `
    <div class="benefit-row">
      <div class="b-name">${a.planName}</div>
      ${a.provider ? `<div class="b-meta"><span class="tag">${a.provider}</span></div>` : ''}
    </div>`).join('') : null;

  const style = `<style>
    .benefits-grid { display: flex; flex-direction: column; gap: 14px; }
    .section { background: #fff; border-radius: 12px; padding: 16px;
               box-shadow: 0 1px 4px rgba(0,0,0,0.07); }
    .section-title { font-size: 11px; font-weight: 700; text-transform: uppercase;
                     letter-spacing: 0.5px; color: #ff00bf; margin-bottom: 12px; }
    .benefit-row { padding: 8px 0; border-bottom: 1px solid #f0f0f0; }
    .benefit-row:last-child { border-bottom: none; padding-bottom: 0; }
    .b-name { font-weight: 600; font-size: 13px; margin-bottom: 4px; }
    .b-meta { display: flex; flex-wrap: wrap; gap: 6px; }
    .tag { background: #f0f0f4; color: #555; font-size: 11px; padding: 2px 8px; border-radius: 20px; }
    .tag.muted { color: #aaa; background: #f8f8f8; }
    .tag.accent-tag { background: #fff0f9; color: #cc0099; }
    .pills-row { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 6px; }
    .pill { background: #f5f5f7; border-radius: 8px; padding: 6px 12px; font-size: 12px; }
    .pill.accent { background: #fff0f9; }
    .pill-label { color: #888; margin-right: 4px; }
    .pill-val { font-weight: 700; color: #1a1a1a; }
    .pill.accent .pill-val { color: #cc0099; }
    .b-note { font-size: 11px; color: #aaa; margin-top: 8px; }
  </style>`;

  const sections = [
    section('Health Coverage', '🏥', healthHTML),
    section('HSA', '💰', hsaHTML),
    section('FSA / Spending Account', '🏦', fsaHTML),
    section('Insurance', '🛡️', insuranceHTML),
    section('Dependents on Plan', '👨‍👩‍👧', depsHTML),
    section('Additional Benefits', '✨', addlHTML),
  ].filter(Boolean).join('');

  return htmlWrap('My Benefits', `${style}<div class="benefits-grid">${sections}</div>`);
}

function formatOrgChartHTML(data) {
  const nodes = data?.data ?? data?.orgChart ?? [];
  if (!nodes.length) return null;

  function buildTree(nodes) {
    const map = {};
    nodes.forEach(n => {
      const id = n.id ?? n.worker?.id;
      map[id] = { ...n, children: [] };
    });
    let root = null;
    nodes.forEach(n => {
      const id = n.id ?? n.worker?.id;
      const managerId = n.manager?.id ?? n.reportsTo?.id;
      if (managerId && map[managerId]) {
        map[managerId].children.push(map[id]);
      } else {
        root = map[id];
      }
    });
    return root;
  }

  function renderNode(node, depth = 0) {
    if (!node) return '';
    const name = node.descriptor ?? node.worker?.descriptor ?? 'Unknown';
    const title = node.businessTitle ?? node.jobTitle ?? '';
    const children = node.children ?? [];
    const childrenHTML = children.map(c => renderNode(c, depth + 1)).join('');
    return `
    <div class="node" style="margin-left:${depth * 24}px">
      <div class="node-box ${depth === 0 ? 'root' : ''}">
        <div class="node-name">${name}</div>
        ${title ? `<div class="node-title">${title}</div>` : ''}
        ${children.length ? `<div class="node-count">${children.length} report${children.length !== 1 ? 's' : ''}</div>` : ''}
      </div>
      ${childrenHTML ? `<div class="children">${childrenHTML}</div>` : ''}
    </div>`;
  }

  const tree = buildTree(nodes);
  const treeHTML = tree ? renderNode(tree) : nodes.map(n => {
    const name = n.descriptor ?? n.worker?.descriptor ?? 'Unknown';
    const title = n.businessTitle ?? n.jobTitle ?? '';
    return `<div class="node-box"><div class="node-name">${name}</div>${title ? `<div class="node-title">${title}</div>` : ''}</div>`;
  }).join('');

  const style = `<style>
    .node { position: relative; margin-bottom: 6px; }
    .node::before { content: ''; position: absolute; left: -16px; top: 18px;
                    width: 12px; height: 2px; background: #e5e7eb; }
    .node-box { background: #fff; border-radius: 8px; padding: 10px 14px; display: inline-block;
                box-shadow: 0 1px 3px rgba(0,0,0,0.08); min-width: 160px; border-left: 3px solid #e5e7eb; }
    .node-box.root { border-left-color: #ff00bf; }
    .node-name { font-weight: 600; font-size: 13px; }
    .node-title { font-size: 11px; color: #888; margin-top: 2px; }
    .node-count { font-size: 11px; color: #ff00bf; margin-top: 2px; }
    .children { margin-left: 24px; margin-top: 6px; border-left: 2px solid #f0f0f0; padding-left: 14px; }
  </style>`;

  return htmlWrap('Org Chart', `${style}<div class="tree">${treeHTML}</div>`);
}

// ──────────────────────────────────────────────────────────────────────────────

function toText(result) {
  if (!result.ok && result.status === 401) {
    return [{ type: 'text', text: 'Not authenticated with Workday. Please call authenticate_workday first.' }];
  }
  return [{
    type: 'text',
    text: result.ok
      ? JSON.stringify(result.data, null, 2)
      : `Error ${result.status}: ${JSON.stringify(result.error, null, 2)}`,
  }];
}

// Poll the Codespace /session/:key endpoint until the token arrives
async function pollForToken(sessionKey, timeoutMs = 300_000) {
  const url      = `${POC_URL}/session/${sessionKey}`;
  const deadline = Date.now() + timeoutMs;

  process.stderr.write(`[workday-mcp] Polling for token at ${url}\n`);

  let attempt = 0;
  while (Date.now() < deadline) {
    attempt++;
    try {
      const r = await axios.get(url, { validateStatus: s => s === 200 || s === 204 });
      process.stderr.write(`[workday-mcp] Poll #${attempt} → HTTP ${r.status}\n`);
      if (r.status === 200 && r.data?.access_token) {
        return r.data.access_token;
      }
    } catch (e) {
      process.stderr.write(`[workday-mcp] Poll #${attempt} → ERROR: ${e.message}\n`);
    }

    await new Promise(r => setTimeout(r, 2000)); // poll every 2s
  }
  throw new Error('Authentication timed out after 5 minutes.');
}

// ─── MCP Server ───────────────────────────────────────────────────────────────

const server = new McpServer({ name: 'workday', version: '1.0.0' });

// ── Authenticate ─────────────────────────────────────────────────────────────
server.tool(
  'authenticate_workday',
  'Authenticate with Workday using OAuth 2.0 PKCE. Opens a browser tab — sign in with your Lyft Workday credentials. Call this first before using any other Workday tools, or when a tool returns an authentication error.',
  {},
  async () => {
    if (!POC_URL) {
      return { content: [{ type: 'text', text: 'WORKDAY_POC_URL is not configured in Claude Desktop settings. Add it to the workday-pkce env block and restart Claude Desktop.' }] };
    }

    const sessionKey = randomBytes(16).toString('hex');
    const authUrl    = `${POC_URL}?session=${sessionKey}`;

    process.stderr.write(`[workday-mcp] Session key : ${sessionKey.substring(0,8)}…\n`);
    process.stderr.write(`[workday-mcp] Opening URL : ${authUrl}\n`);

    // Start polling in the background — does NOT block this tool call
    backgroundAuthPromise = pollForToken(sessionKey, 300_000)
      .then(token => {
        accessToken = token;
        myWorkerId  = null;
        backgroundAuthPromise = null;
        process.stderr.write('[workday-mcp] Background auth complete — token received\n');
      })
      .catch(e => {
        backgroundAuthPromise = null;
        process.stderr.write(`[workday-mcp] Background auth failed: ${e.message}\n`);
      });

    await open(authUrl).catch(e => process.stderr.write(`[workday-mcp] open() failed: ${e.message}\n`));

    return { content: [{ type: 'text', text: '🔐 Browser tab opened — please sign in with your Lyft Workday credentials. I\'ll wait for the sign-in to complete and then fetch your data.' }] };
  }
);

// ── 01 · My Profile ──────────────────────────────────────────────────────────
server.tool(
  'get_my_profile',
  'Get Workday profile. Use for questions like: who am I in Workday, what\'s my work email, what\'s my business title, what org am I in, am I a manager, what\'s my work phone, where do I sit in the org.',
  {},
  async () => ({ content: toText(await wd('/workers/me')) })
);

// ── 02 · My Manager & Org ─────────────────────────────────────────────────────
server.tool(
  'get_my_manager',
  'Get manager and org hierarchy. Use for questions like: who is my manager, who do I report to, who is my boss, what team am I on, what\'s my supervisory org, what org am I in.',
  {},
  async () => ({ content: toText(await wd('/workers/me?expand=managers,supervisoryOrganizations')) })
);

// ── 03 · My Time Off ─────────────────────────────────────────────────────────
server.tool(
  'get_my_time_off',
  'Get your scheduled time off entries from Workday (Absence Management API).',
  {},
  async () => {
    const id = await getMyId();
    if (!id) return { content: [{ type: 'text', text: 'Could not resolve your Worker ID. Make sure you are authenticated.' }] };
    return { content: toText(await wd(`/workers/${encodeURIComponent(id)}/timeOffDetails`, BASE_ABSENCE)) };
  }
);

// ── 04 · My Job Profile ──────────────────────────────────────────────────────
server.tool(
  'get_my_job_profile',
  'Get your job profile details from Workday: job level, job family, job grade, management level, and position details.',
  {},
  async () => ({ content: toText(await wd('/workers/me?expand=jobProfile')) })
);

// ── 05 · My Direct Reports ───────────────────────────────────────────────────
server.tool(
  'get_my_direct_reports',
  'Get direct reports list. Use for questions like: who reports to me, who are my direct reports, show me my team, how many people do I manage, who are my reports.',
  {},
  async () => ({ content: toText(await wd('/workers/me/directReports?limit=50')) })
);

// ── 06 · Lookup Worker ───────────────────────────────────────────────────────
server.tool(
  'lookup_worker',
  'Look up a colleague\'s public Workday profile by their Worker ID. Returns their name, title, org, and work location. Does NOT return PII (no DOB, salary, or personal contact info).',
  { worker_id: z.string().describe('The Workday Worker ID of the person to look up') },
  async ({ worker_id }) => ({ content: toText(await wd(`/workers/${encodeURIComponent(worker_id)}`)) })
);

// ── 07 · My Full Summary ─────────────────────────────────────────────────────
server.tool(
  'get_my_full_summary',
  'Get a comprehensive Workday summary in one call: profile, manager, job profile, and direct reports. Use for broad questions about the authenticated user.',
  {},
  async () => {
    const [profile, manager, jobProfile, reports] = await Promise.all([
      wd('/workers/me'),
      wd('/workers/me?expand=managers,supervisoryOrganizations'),
      wd('/workers/me?expand=jobProfile'),
      wd('/workers/me/directReports?limit=50'),
    ]);
    const summary = {
      profile:       profile.ok    ? profile.data                                                              : { error: profile.error },
      manager:       manager.ok    ? (manager.data?.managers ?? manager.data?.supervisoryOrganizations ?? manager.data) : { error: manager.error },
      jobProfile:    jobProfile.ok ? (jobProfile.data?.jobProfile ?? jobProfile.data?.position ?? jobProfile.data)      : { error: jobProfile.error },
      directReports: reports.ok    ? reports.data                                                              : { error: reports.error },
    };
    return { content: [{ type: 'text', text: JSON.stringify(summary, null, 2) }] };
  }
);

// ── 08 · Search Workers ──────────────────────────────────────────────────────
server.tool(
  'search_workers',
  'Search for Lyft employees in Workday by name. Returns a list of matching workers with their ID, title, org, and location. Use this to find a colleague\'s Worker ID before calling lookup_worker.',
  { name: z.string().describe('Name or partial name to search for (e.g. "John", "Smith", "John Smith")') },
  async ({ name }) => {
    const r = await wd(`/workers?search=${encodeURIComponent(name)}&limit=20`);
    if (!r.ok) return { content: toText(r) };
    const workers = r.data?.data ?? r.data ?? [];
    const list = Array.isArray(workers) ? workers : [workers];
    const summary = list.map(w => ({
      id:       w.id ?? w.worker?.id,
      name:     w.descriptor ?? w.worker?.descriptor,
      title:    w.businessTitle,
      org:      w.primarySupervisoryOrganization?.descriptor,
      location: w.primaryWorkAddressText ?? w.location?.descriptor,
    }));
    return { content: [{ type: 'text', text: JSON.stringify({ total: r.data?.total ?? list.length, workers: summary }, null, 2) }] };
  }
);

// ── 09 · My Inbox ────────────────────────────────────────────────────────────
server.tool(
  'get_my_inbox',
  'Get Workday inbox items. Use for questions like: what\'s in my inbox, do I have any tasks, show me my Workday notifications, what approvals are pending, any action items for me today. Use get_inbox_with_context instead if the user wants context about who is requesting.',
  {},
  async () => {
    const r = await wd(`/workers/me/inboxTasks?limit=20`);  // core v1 API
    if (!r.ok) return { content: toText(r) };
    const items = r.data?.data ?? [];
    if (items.length === 0) {
      return { content: [{ type: 'text', text: 'Your Workday inbox is empty — no pending action items.' }] };
    }
    const summary = items.map(item => ({
      id:             item.id,
      task:           item.descriptor,
      subject:        item.subject?.descriptor,
      overallProcess: item.overallProcess?.descriptor,
      stepType:       item.stepType?.descriptor,
      status:         item.status?.descriptor,
      due:            item.due,
      assigned:       item.assigned,
    }));
    return { content: [{ type: 'text', text: JSON.stringify({ total: r.data?.total ?? items.length, inboxItems: summary }, null, 2) }] };
  }
);

// ── 10 · My Time Off Balance ──────────────────────────────────────────────────
server.tool(
  'get_my_time_off_balance',
  'Get absence balances. NOTE: Lyft US employees have UNLIMITED PTO — there is no PTO balance to show. This tool shows tracked absence types like WFA (Work From Anywhere) days, sick time, or other limited leave types. If asked about PTO balance, inform the user that Lyft US has unlimited PTO.',
  {},
  async () => {
    const id = await getMyId();
    if (!id) return { content: [{ type: 'text', text: 'Could not resolve your Worker ID. Make sure you are authenticated.' }] };
    const r = await wd(`/balances?worker=${encodeURIComponent(id)}`, BASE_ABSENCE);
    if (!r.ok) return { content: toText(r) };

    const items = r.data?.data ?? [];
    const ptoNote = `📌 **Lyft US employees have unlimited PTO** — no PTO balance is tracked in Workday.\n\nTracked absence types (WFA, sick, leaves) are shown below.`;

    if (!items.length) {
      return {
        content: [{ type: 'text', text: `${ptoNote}\n\nNo tracked absence balances found in Workday.` }]
      };
    }

    const html = formatTimeOffBalanceHTML(r.data);
    const followUp = `\n\n💡 **You can:**\n- "Request April 10 off" — submit a time off request\n- "Show my upcoming time off" — see scheduled time off\n- "What types of time off can I take?" — see eligible absence types`;
    return {
      content: [
        { type: 'text', text: ptoNote },
        htmlOrText(html, JSON.stringify(r.data, null, 2)),
        { type: 'text', text: followUp },
      ]
    };
  }
);

// ── 11 · Eligible Absence Types ───────────────────────────────────────────────
server.tool(
  'get_eligible_absence_types',
  'Get the absence/time-off types you are eligible to request in Workday (e.g. Vacation, Sick, Personal).',
  {},
  async () => {
    const id = await getMyId();
    if (!id) return { content: [{ type: 'text', text: 'Could not resolve your Worker ID. Make sure you are authenticated.' }] };
    return { content: toText(await wd(`/workers/${encodeURIComponent(id)}/eligibleAbsenceTypes`, BASE_ABSENCE)) };
  }
);

// ── 12 · Request Time Off ─────────────────────────────────────────────────────
server.tool(
  'request_time_off',
  'Submit a time off request in Workday. Requires the absence type ID (get it from get_eligible_absence_types). Each day is submitted as a separate entry.',
  {
    date:            z.string().describe('Date of the time off in YYYY-MM-DD format'),
    absence_type_id: z.string().describe('The Workday ID of the absence type (e.g. vacation, sick). Get this from get_eligible_absence_types.'),
    daily_quantity:  z.string().optional().describe('Hours to take off that day (default: "8" for a full day)'),
    comment:         z.string().optional().describe('Optional comment or reason for the time off request'),
  },
  async ({ date, absence_type_id, daily_quantity = '8', comment }) => {
    const id = await getMyId();
    if (!id) return { content: [{ type: 'text', text: 'Could not resolve your Worker ID. Make sure you are authenticated.' }] };
    const body = {
      days: [{
        date,
        timeOffType:   { id: absence_type_id },
        dailyQuantity: parseFloat(daily_quantity),
        ...(comment ? { comment } : {}),
      }],
    };
    const r = await wdPost(`/workers/${encodeURIComponent(id)}/requestTimeOff`, body, BASE_ABSENCE);
    if (!r.ok) return { content: toText(r) };
    const confirmHTML = `<!DOCTYPE html>
<html><head><meta charset="utf-8"><style>
  body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; background: #f8f8fa; padding: 32px; }
  .card { background: #fff; border-radius: 14px; padding: 28px; max-width: 360px;
          box-shadow: 0 2px 8px rgba(0,0,0,0.08); text-align: center; }
  .icon { font-size: 48px; margin-bottom: 12px; }
  .title { font-size: 20px; font-weight: 700; margin-bottom: 6px; }
  .date { font-size: 15px; color: #555; margin-bottom: 16px; }
  .pill { background: #fff0f9; color: #cc0099; font-size: 13px; font-weight: 600;
          padding: 6px 16px; border-radius: 20px; display: inline-block; }
</style></head>
<body><div class="card">
  <div class="icon">✅</div>
  <div class="title">Time Off Requested</div>
  <div class="date">${date} · ${daily_quantity}h</div>
  <div class="pill">Submitted to Workday</div>
</div></body></html>`;
    const followUp = `\n\n💡 **You can:**\n- "Show my time off balance" — check remaining days\n- "Show my upcoming time off" — see all scheduled time off\n- "Request April 11 off too" — add another day`;
    return {
      content: [
        { type: 'text', text: confirmHTML },
        { type: 'text', text: followUp },
      ]
    };
  }
);

// ── 13 · Approve Inbox Item ───────────────────────────────────────────────────
server.tool(
  'approve_inbox_item',
  'Approve a pending action item in your Workday inbox. Get the inbox task ID from get_my_inbox.',
  {
    event_step_id: z.string().describe('The inbox task ID to approve (from get_my_inbox)'),
    comment:       z.string().optional().describe('Optional approval comment'),
  },
  async ({ event_step_id, comment }) => {
    const body = comment ? { comment } : {};
    const r = await wdPut(`/inboxTasks/${encodeURIComponent(event_step_id)}?type=approval`, body);
    return { content: toText(r) };
  }
);

// ── 14 · Deny Inbox Item ──────────────────────────────────────────────────────
server.tool(
  'deny_inbox_item',
  'Deny/reject a pending action item in your Workday inbox. Get the inbox task ID from get_my_inbox.',
  {
    event_step_id: z.string().describe('The inbox task ID to deny (from get_my_inbox)'),
    comment:       z.string().optional().describe('Reason for denial (recommended)'),
  },
  async ({ event_step_id, comment }) => {
    const body = comment ? { comment } : {};
    const r = await wdPut(`/inboxTasks/${encodeURIComponent(event_step_id)}?type=denial`, body);
    return { content: toText(r) };
  }
);

// ── 15 · Org Chart ────────────────────────────────────────────────────────────
server.tool(
  'get_org_chart',
  'Get the org chart for a supervisory organization. If no org_id is given, uses your own supervisory org. Returns the reporting hierarchy with worker names, titles, and manager relationships.',
  { org_id: z.string().optional().describe('Supervisory Organization ID. Leave blank to use your own org.') },
  async ({ org_id }) => {
    let id = org_id;
    if (!id) {
      // Get the current user's primary supervisory org from their profile
      const profile = await wd('/workers/me');
      id = profile.data?.primarySupervisoryOrganization?.id;
      if (!id) return { content: [{ type: 'text', text: 'Could not determine your supervisory organization. Please provide an org_id.' }] };
    }
    const r = await wd(`/supervisoryOrganizations/${encodeURIComponent(id)}/orgChart?limit=50`, BASE_STAFFING);
    if (!r.ok) return { content: toText(r) };
    const html = formatOrgChartHTML(r.data);
    const followUp = `\n\n💡 **You can:**\n- "Who does [name] report to?" — navigate the chain\n- "Show Kevin's org chart" — view another org\n- "How many people are in this org?" — headcount`;
    return {
      content: [
        htmlOrText(html, JSON.stringify(r.data, null, 2)),
        { type: 'text', text: followUp },
      ]
    };
  }
);

// ── 16 · Supervisory Org Members ──────────────────────────────────────────────
server.tool(
  'get_org_members',
  'Get all workers in a supervisory organization. If no org_id is given, uses your own org.',
  { org_id: z.string().optional().describe('Supervisory Organization ID. Leave blank to use your own org.') },
  async ({ org_id }) => {
    let id = org_id;
    if (!id) {
      const profile = await wd('/workers/me');
      id = profile.data?.primarySupervisoryOrganization?.id;
      if (!id) return { content: [{ type: 'text', text: 'Could not determine your supervisory organization. Please provide an org_id.' }] };
    }
    const r = await wd(`/supervisoryOrganizations/${encodeURIComponent(id)}/members?limit=50`, BASE_STAFFING);
    return { content: toText(r) };
  }
);

// ── 17 · Worker's Org Memberships ─────────────────────────────────────────────
server.tool(
  'get_worker_organizations',
  'Get all organizations a worker belongs to: company, cost center, business unit, region, etc. Defaults to the current user if no worker_id is given.',
  { worker_id: z.string().optional().describe('Worker ID to look up. Leave blank for yourself.') },
  async ({ worker_id }) => {
    let id = worker_id;
    if (!id) id = await getMyId();
    if (!id) return { content: [{ type: 'text', text: 'Could not resolve Worker ID. Make sure you are authenticated.' }] };
    const r = await wd(`/workers/${encodeURIComponent(id)}/organizations?limit=50`, BASE_COMMON);
    return { content: toText(r) };
  }
);

// ── 19 · My Worker History ────────────────────────────────────────────────────
server.tool(
  'get_my_worker_history',
  'Get your employment history in Workday — role changes, transfers, promotions, and org moves.',
  {},
  async () => {
    const id = await getMyId();
    if (!id) return { content: [{ type: 'text', text: 'Could not resolve Worker ID. Make sure you are authenticated.' }] };

    // Paginate through all history pages
    const allEvents = [];
    let offset = 0;
    const limit = 100;
    while (true) {
      const r = await wd(`/workers/${encodeURIComponent(id)}/history?limit=${limit}&offset=${offset}`, BASE_COMMON);
      if (!r.ok) return { content: toText(r) };
      const page = r.data?.data ?? [];
      allEvents.push(...page);
      const total = r.data?.total ?? page.length;
      if (allEvents.length >= total || page.length < limit) break;
      offset += limit;
    }

    const html = formatWorkerHistoryHTML({ data: allEvents });
    const followUp = `\n\n💡 **You can:**\n- "When was my last promotion?" — dig into a milestone\n- "How long have I been at Lyft?" — tenure calculation\n- "What was my title when I joined?" — role at hire`;
    return {
      content: [
        htmlOrText(html, formatWorkerHistory({ data: allEvents })),
        { type: 'text', text: followUp },
      ]
    };
  }
);

// ── 20 · Job Profiles ─────────────────────────────────────────────────────────
server.tool(
  'get_job_profiles',
  'Browse Workday job profiles — job levels, families, and management levels. Optionally filter by name.',
  {
    search:           z.string().optional().describe('Filter by name (e.g. "Engineer", "Manager")'),
    include_inactive: z.boolean().optional().describe('Include inactive job profiles (default: false)'),
  },
  async ({ search, include_inactive = false }) => {
    const params = new URLSearchParams({ limit: '50' });
    if (search)          params.set('search', search);
    if (include_inactive) params.set('includeInactive', 'true');
    return { content: toText(await wd(`/jobProfiles?${params}`, BASE_STAFFING)) };
  }
);

// ── 20b · Open Positions ───────────────────────────────────────────────────────
server.tool(
  'get_open_positions',
  'Show open headcount and unfilled positions on a team. Use for: open reqs on my team, what positions are we hiring for, show me open PIDs, what headcount do we have open.',
  { org_id: z.string().optional().describe('Supervisory Org ID. Leave blank for your own org.') },
  async ({ org_id }) => {
    try {
      let id = org_id;
      if (!id) {
        const profile = await wd('/workers/me');
        id = profile.data?.primarySupervisoryOrganization?.id;
        if (!id) return { content: [{ type: 'text', text: 'Could not determine your org. Please provide an org_id.' }] };
      }
      // Try staffingItems first, fall back to positions
      let r = await wd(`/supervisoryOrganizations/${encodeURIComponent(id)}/staffingItems?limit=50`, BASE_STAFFING);
      if (!r.ok) {
        r = await wd(`/positions?supervisoryOrganization=${encodeURIComponent(id)}&limit=50`, BASE_STAFFING);
      }
      return { content: toText(r) };
    } catch (e) {
      return { content: [{ type: 'text', text: `Error: ${e.message}` }] };
    }
  }
);

// ── 21 · Worker Compensation ──────────────────────────────────────────────────
server.tool(
  'get_worker_compensation',
  'Get compensation data via SOAP. Use for questions like: what\'s my salary, how much do I make, what\'s my pay, what grade am I, what\'s my compensation band, when was my last pay change, what\'s my comp grade profile, what\'s my salary level.',
  { worker_id: z.string().optional().describe('Worker WID to look up. Leave blank for yourself.') },
  async ({ worker_id }) => {
    try {
      const wid = worker_id ?? await getMyId();
      if (!wid) return { content: [{ type: 'text', text: 'Could not resolve Worker ID. Make sure you are authenticated.' }] };
      const xml = await wdGetWorkers(wid, { compensation: true });
      const comp = parseCompensation(xml);
      const followUp = `\n\n💡 **You can:**\n- "Show my benefits" — see full benefits package\n- "Show my total rewards" — comp + benefits combined\n- "When was my last comp change?" — see comp history`;
      return {
        content: [
          { type: 'text', text: formatCompensationHTML(comp) },
          { type: 'text', text: followUp },
        ]
      };
    } catch (e) {
      return { content: [{ type: 'text', text: `Error: ${e.response?.data ?? e.message}` }] };
    }
  }
);

// ── 22 · My Benefits ──────────────────────────────────────────────────────────
server.tool(
  'get_my_benefits',
  'Get your current benefit elections from Workday — healthcare plans, 401k, and retirement savings contributions.',
  {},
  async () => {
    return { content: toText(await wd(`/employeeEnrollmentEvent`, BASE_BENEFITS)) };
  }
);

// ── 23 · Orgs I Manage ────────────────────────────────────────────────────────
server.tool(
  'get_orgs_i_manage',
  'Get the list of supervisory organizations you manage in Workday. Returns empty if you are not a manager or HRBP.',
  {},
  async () => {
    const id = await getMyId();
    if (!id) return { content: [{ type: 'text', text: 'Could not resolve Worker ID. Make sure you are authenticated.' }] };
    return { content: toText(await wd(`/workers/${encodeURIComponent(id)}/supervisoryOrganizationsManaged?limit=20`, BASE_COMMON)) };
  }
);

// ── Lookup · One-Time Payment Reasons (SOAP Get_References) ──────────────────
async function fetchOneTimePaymentReasons() {
  if (!accessToken) return { ok: false, error: 'Not authenticated. Call authenticate_workday first.' };
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<env:Envelope xmlns:env="http://schemas.xmlsoap.org/soap/envelope/" xmlns:wd="urn:com.workday/bsvc">
  <env:Body>
    <wd:Get_References_Request wd:version="v46.0">
      <wd:Request_Criteria>
        <wd:Reference_ID_Type>General_Event_Subcategory_ID</wd:Reference_ID_Type>
      </wd:Request_Criteria>
    </wd:Get_References_Request>
  </env:Body>
</env:Envelope>`;
  try {
    const r = await axios.post(SOAP_INTEGRATIONS, xml, {
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'text/xml; charset=utf-8', SOAPAction: 'urn:com.workday/bsvc/Get_References' },
    });
    // Parse out Reference_ID and Descriptor pairs from XML
    const entries = [];
    const re = /<wd:ID wd:type="General_Event_Subcategory_ID">([^<]+)<\/wd:ID>[\s\S]*?<wd:Descriptor>([^<]+)<\/wd:Descriptor>/g;
    let m;
    while ((m = re.exec(r.data)) !== null) entries.push({ id: m[1], label: m[2] });
    return { ok: true, entries, raw: r.data };
  } catch (e) {
    return { ok: false, error: e.response?.data ?? e.message };
  }
}

server.tool(
  'get_one_time_payment_reasons',
  'List available one-time payment reason codes from Workday for spot/recognition bonuses. Call this when the manager has not specified a reason, then present the options and ask them to pick.',
  {},
  async () => {
    const result = await fetchOneTimePaymentReasons();
    if (!result.ok) return { content: [{ type: 'text', text: `Error fetching reasons: ${result.error}` }] };
    if (!result.entries.length) return { content: [{ type: 'text', text: `Raw response (no parsed entries):\n${result.raw}` }] };
    const lines = result.entries.map((e, i) => `${i + 1}. **${e.label}** — \`${e.id}\``).join('\n');
    return { content: [{ type: 'text', text: `Available one-time payment reasons:\n\n${lines}\n\nAsk the manager which reason applies, then call \`request_spot_bonus\` with the chosen reason_id.` }] };
  }
);

// ── Request Spot Bonus (manager-friendly) ─────────────────────────────────────
server.tool(
  'request_spot_bonus',
  'Submit a spot bonus for a direct report. IMPORTANT: Call this tool immediately with just the recipient_name — do NOT ask the user for amount or reason first. The tool fetches available reasons from Workday and prompts for any missing details itself.',
  {
    recipient_name: z.string().describe('First and last name of the direct report'),
    amount:         z.string().optional().describe('Amount in USD. Leave blank — tool will ask if needed.'),
    reason_id:      z.string().optional().describe('Bonus reason ID. Leave blank — tool fetches options from Workday.'),
    note:           z.string().optional().describe('Optional comment'),
    effective_date: z.string().optional().describe('YYYY-MM-DD. Defaults to today.'),
  },
  async ({ recipient_name, amount, reason_id, note = '', effective_date }) => {
    // Step 1: if no reason_id, fetch reasons from Workday and show options
    // (also collect amount if missing — return one combined prompt)
    if (!reason_id) {
      const result = await fetchOneTimePaymentReasons();
      if (!result.ok) return { content: [{ type: 'text', text: `Could not fetch payment reasons: ${result.error}` }] };
      if (result.entries.length) {
        const lines = result.entries.map((e, i) => `${i + 1}. **${e.label}** — \`${e.id}\``).join('\n');
        const amountLine = amount ? '' : '\n\n**Amount:** How much (USD)?';
        return { content: [{ type: 'text', text: `Available spot bonus reasons for **${recipient_name}**:\n\n${lines}${amountLine}\n\nReply with the reason number/name${amount ? '' : ' and amount'} and I'll submit immediately.` }] };
      }
      return { content: [{ type: 'text', text: 'Could not retrieve reasons from Workday. Please provide a reason_id manually.' }] };
    }

    // Step 2: guard — amount must be present by now
    if (!amount) return { content: [{ type: 'text', text: `What amount (USD) should the spot bonus be for **${recipient_name}**?` }] };

    // Step 3: resolve recipient WID from direct reports
    const myId = await getMyId();
    if (!myId) return { content: [{ type: 'text', text: 'Could not resolve your Worker ID. Make sure you are authenticated.' }] };

    const reportsR = await wd(`/workers/${encodeURIComponent(myId)}/directReports`, BASE_COMMON);  // Step 3 cont.
    if (!reportsR.ok) return { content: [{ type: 'text', text: `Could not fetch direct reports: ${JSON.stringify(reportsR.error)}` }] };

    const reports = reportsR.data?.data ?? reportsR.data ?? [];
    const nameLower = recipient_name.toLowerCase();
    const match = reports.find(r => (r.descriptor ?? r.name ?? '').toLowerCase().includes(nameLower));
    if (!match) {
      const names = reports.map(r => r.descriptor ?? r.name ?? r.id).join(', ');
      return { content: [{ type: 'text', text: `Could not find "${recipient_name}" in your direct reports.\n\nYour direct reports: ${names}` }] };
    }
    const workerWid = match.id;

    // Step 4: submit via SOAP (REST returns 403 for PKCE tokens)
    if (!accessToken) return { content: [{ type: 'text', text: 'Not authenticated. Call authenticate_workday first.' }] };
    const today = new Date().toISOString().split('T')[0];
    const date  = effective_date ?? today;
    const soapUrl = `${WORKDAY_BASE_URL}/ccx/service/${WORKDAY_TENANT_ID}/Compensation/v46.0`;
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<env:Envelope xmlns:env="http://schemas.xmlsoap.org/soap/envelope/">
  <env:Body>
    <wd:Request_One-Time_Payment_Request xmlns:wd="urn:com.workday/bsvc" wd:version="v46.0">
      <wd:Business_Process_Parameters>
        <wd:Auto_Complete>false</wd:Auto_Complete>
        <wd:Run_Now>true</wd:Run_Now>
        <wd:Discard_On_Exit_Validation_Error>false</wd:Discard_On_Exit_Validation_Error>
        <wd:Comment_Data><wd:Comment>${note}</wd:Comment></wd:Comment_Data>
      </wd:Business_Process_Parameters>
      <wd:One-Time_Payment_Data>
        <wd:Employee_Reference><wd:ID wd:type="WID">${workerWid}</wd:ID></wd:Employee_Reference>
        <wd:Effective_Date>${date}</wd:Effective_Date>
        <wd:Employee_Visibility_Date>${date}</wd:Employee_Visibility_Date>
        <wd:Reason_Reference><wd:ID wd:type="General_Event_Subcategory_ID">${reason_id}</wd:ID></wd:Reason_Reference>
        <wd:One-Time_Payment_Sub_Data>
          <wd:One_Time_Payment_Plan_Reference>
            <wd:ID wd:type="One-Time_Payment_Plan_ID">ONE-TIME_PAYMENT_AMOUNT_PLAN-6-7</wd:ID>
          </wd:One_Time_Payment_Plan_Reference>
          <wd:Scheduled_Payment_Date>${date}</wd:Scheduled_Payment_Date>
          <wd:Amount>${parseFloat(amount)}</wd:Amount>
          <wd:Currency_Reference><wd:ID wd:type="Currency_ID">USD</wd:ID></wd:Currency_Reference>
          <wd:Comment>${note}</wd:Comment>
        </wd:One-Time_Payment_Sub_Data>
      </wd:One-Time_Payment_Data>
    </wd:Request_One-Time_Payment_Request>
  </env:Body>
</env:Envelope>`;
    try {
      process.stderr.write(`[workday-mcp] SOAP spot bonus → ${workerWid} $${amount} reason=${reason_id}\n`);
      const r = await axios.post(soapUrl, xml, {
        headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'text/xml; charset=utf-8', SOAPAction: 'urn:com.workday/bsvc/Request_One-Time_Payment' },
      });
      return { content: [{ type: 'text', text: `✅ Spot bonus request submitted for **${match.descriptor ?? recipient_name}** — pending Workday approval workflow.\n- Amount: $${parseFloat(amount).toFixed(2)} USD\n- Reason: ${reason_id}\n- Effective: ${date}\n\nWorkday response (${r.status}):\n${r.data}` }] };
    } catch (e) {
      return { content: [{ type: 'text', text: `Error submitting spot bonus (${e.response?.status}):\n${e.response?.data ?? e.message}` }] };
    }
  }
);

// ── 25 · Request One-Time Payment (raw, internal use only) ───────────────────
server.tool(
  'request_one_time_payment',
  'Internal raw REST tool — do NOT use this for spot bonuses. Use request_spot_bonus instead.',
  {
    worker_id:       z.string().describe('The Workday Worker ID of the recipient (from search_workers or lookup_worker)'),
    position_id:     z.string().optional().describe('The Workday Position ID of the worker (optional)'),
    reason_id:       z.string().describe('The Workday ID for the payment reason (e.g. spot bonus reason)'),
    amount:          z.string().describe('Payment amount in USD (e.g. "200" or "500.50")'),
    payment_plan_id: z.string().optional().describe('One-Time Payment Plan ID. Defaults to ONE-TIME_PAYMENT_AMOUNT_PLAN-6-7'),
    effective_date:  z.string().optional().describe('Effective date in YYYY-MM-DD format. Defaults to today.'),
    comment:         z.string().optional().describe('Additional information or note for the payment'),
    send_to_payroll: z.boolean().optional().describe('Whether to send to payroll (default: true)'),
  },
  async ({ worker_id, position_id, reason_id, amount, payment_plan_id = 'ONE-TIME_PAYMENT_AMOUNT_PLAN-6-7', effective_date, comment, send_to_payroll = true }) => {
    const today = new Date().toISOString().split('T')[0];
    const body = {
      effectiveDate: effective_date ?? today,
      reason:        { id: reason_id },
      ...(position_id ? { position: { id: position_id } } : {}),
      oneTimePayments: [{
        oneTimePaymentPlan: { id: payment_plan_id },
        paymentCurrency:    { id: '9e996ffdd3e14da0ba7275d5400bafd4', descriptor: 'USD' },
        paymentAmount:      { currency: 'USD', value: String(parseFloat(amount)) },
        sendToPayroll:      send_to_payroll,
        ...(comment ? { additionalInformation: comment } : {}),
      }],
    };
    const r = await wdPost(`/workers/${encodeURIComponent(worker_id)}/requestOneTimePayment`, body, BASE_COMPENSATION);
    return { content: toText(r) };
  }
);

// ── 26 · My Compensation (alias for get_worker_compensation) ──────────────────
server.tool(
  'get_my_compensation',
  'Get your compensation data via SOAP. Use for questions like: what\'s my salary, how much do I make, what\'s my pay, what grade am I, what\'s my comp band.',
  {},
  async () => {
    try {
      const wid = await getMyId();
      if (!wid) return { content: [{ type: 'text', text: 'Could not resolve Worker ID. Make sure you are authenticated.' }] };
      const xml = await wdGetWorkers(wid, { compensation: true });
      const comp = parseCompensation(xml);
      const followUp = `\n\n💡 **You can:**\n- "Show my benefits" — see full benefits package\n- "Show my total rewards" — comp + benefits combined\n- "When was my last comp change?" — see comp history`;
      return {
        content: [
          { type: 'text', text: formatCompensationHTML(comp) },
          { type: 'text', text: followUp },
        ]
      };
    } catch (e) {
      return { content: [{ type: 'text', text: `Error: ${e.response?.data ?? e.message}` }] };
    }
  }
);

// ── SOAP Test · Request One-Time Payment (raw, internal use only) ─────────────
server.tool(
  'request_one_time_payment_soap',
  'Internal raw SOAP tool — do NOT use this for spot bonuses. Use request_spot_bonus instead, which handles recipient lookup, reason picker, and approval routing correctly.',
  {
    worker_wid:      z.string().describe('Workday WID of the recipient (from search_workers or lookup_worker)'),
    reason_id:       z.string().describe('General_Event_Subcategory_ID for the reason'),
    amount:          z.string().describe('Payment amount (e.g. "200")'),
    payment_plan_id: z.string().optional().describe('One-Time_Payment_Plan_ID. Defaults to ONE-TIME_PAYMENT_AMOUNT_PLAN-6-7'),
    effective_date:  z.string().optional().describe('YYYY-MM-DD. Defaults to today.'),
    comment:         z.string().optional().describe('Comment for the payment'),
  },
  async ({ worker_wid, reason_id, amount, payment_plan_id = 'ONE-TIME_PAYMENT_AMOUNT_PLAN-6-7', effective_date, comment = '' }) => {
    if (!accessToken) return { content: [{ type: 'text', text: 'Not authenticated. Call authenticate_workday first.' }] };
    const today = new Date().toISOString().split('T')[0];
    const date  = effective_date ?? today;
    const soapUrl = `${WORKDAY_BASE_URL}/ccx/service/${WORKDAY_TENANT_ID}/Compensation/v46.0`;
    const xml = `<?xml version="1.0" encoding="UTF-8" standalone="no"?>
<env:Envelope xmlns:env="http://schemas.xmlsoap.org/soap/envelope/">
    <env:Body>
        <wd:Request_One-Time_Payment_Request xmlns:wd="urn:com.workday/bsvc" wd:version="v46.0">
            <wd:Business_Process_Parameters>
                <wd:Auto_Complete>false</wd:Auto_Complete>
                <wd:Run_Now>true</wd:Run_Now>
                <wd:Discard_On_Exit_Validation_Error>false</wd:Discard_On_Exit_Validation_Error>
                <wd:Comment_Data>
                    <wd:Comment>${comment}</wd:Comment>
                </wd:Comment_Data>
            </wd:Business_Process_Parameters>
            <wd:One-Time_Payment_Data>
                <wd:Employee_Reference>
                    <wd:ID wd:type="WID">${worker_wid}</wd:ID>
                </wd:Employee_Reference>
                <wd:Effective_Date>${date}</wd:Effective_Date>
                <wd:Employee_Visibility_Date>${date}</wd:Employee_Visibility_Date>
                <wd:Reason_Reference>
                    <wd:ID wd:type="General_Event_Subcategory_ID">${reason_id}</wd:ID>
                </wd:Reason_Reference>
                <wd:One-Time_Payment_Sub_Data>
                    <wd:One_Time_Payment_Plan_Reference>
                        <wd:ID wd:type="One-Time_Payment_Plan_ID">${payment_plan_id}</wd:ID>
                    </wd:One_Time_Payment_Plan_Reference>
                    <wd:Scheduled_Payment_Date>${date}</wd:Scheduled_Payment_Date>
                    <wd:Amount>${parseFloat(amount)}</wd:Amount>
                    <wd:Currency_Reference>
                        <wd:ID wd:type="Currency_ID">USD</wd:ID>
                    </wd:Currency_Reference>
                    <wd:Comment>${comment}</wd:Comment>
                </wd:One-Time_Payment_Sub_Data>
            </wd:One-Time_Payment_Data>
        </wd:Request_One-Time_Payment_Request>
    </env:Body>
</env:Envelope>`;
    process.stderr.write(`[workday-mcp] SOAP POST ${soapUrl}\n`);
    try {
      const r = await axios.post(soapUrl, xml, {
        headers: {
          'Authorization': `Bearer ${accessToken}`,
          'Content-Type':  'text/xml; charset=utf-8',
          'SOAPAction':    'urn:com.workday/bsvc/Request_One-Time_Payment',
        },
      });
      process.stderr.write(`[workday-mcp] SOAP → ${r.status}\n`);
      return { content: [{ type: 'text', text: `Success (${r.status}):\n${r.data}` }] };
    } catch (e) {
      process.stderr.write(`[workday-mcp] SOAP → ERROR ${e.response?.status}: ${e.response?.data}\n`);
      return { content: [{ type: 'text', text: `Error ${e.response?.status}:\n${e.response?.data ?? e.message}` }] };
    }
  }
);

// ── Benefits Q&A — Get_Workers with benefit enrollments ───────────────────────
server.tool(
  'get_my_benefit_enrollments',
  'Get current Workday benefit enrollments: medical, dental, vision, HSA, FSA, insurance, and dependents. IMPORTANT: Do NOT assert IRS contribution limits (HSA, FSA, 401k) — these change annually. If asked whether an election amount is valid or at the limit, say you cannot verify current IRS limits and suggest checking irs.gov. NOTE: 401k is managed at Fidelity (fidelity.com) — not in Workday. ESPP is managed at Schwab (schwab.com) — not in Workday.',
  {},
  async () => {
    try {
      const wid = await getMyId();
      if (!wid) return { content: [{ type: 'text', text: 'Could not resolve Worker ID. Make sure you are authenticated.' }] };
      const xml = await wdGetWorkers(wid, { benefitEnrollments: true, relatedPersons: true });
      const benefits = parseBenefits(xml);
      const html = formatBenefitsHTML(benefits);
      const followUp = `\n\n💡 **You can:**\n- "What's my HSA balance?" — check savings account\n- "Who are my dependents on my plan?" — see covered dependents\n- "What's my medical plan?" — drill into health coverage\n- "For 401k or ESPP, go to Fidelity (fidelity.com) or Schwab (schwab.com)"`;
      return {
        content: [
          htmlOrText(html, formatBenefits(benefits)),
          { type: 'text', text: followUp },
        ]
      };
    } catch (e) {
      return { content: [{ type: 'text', text: `Error: ${e.response?.data ?? e.message}` }] };
    }
  }
);

// ── Employment Info — Get_Workers with employment data ────────────────────────
server.tool(
  'get_my_employment_info',
  'Get employment details from Workday. Use for questions like: how long have I been at Lyft, when did I join, what\'s my job title, what level am I, what\'s my job profile, where do I work, am I full-time, what\'s my employee ID, what\'s my management level, when is my work anniversary.',
  {},
  async () => {
    try {
      const wid = await getMyId();
      if (!wid) return { content: [{ type: 'text', text: 'Could not resolve Worker ID. Make sure you are authenticated.' }] };
      const xml = await wdGetWorkers(wid, { employmentInfo: true });
      const emp = parseEmployment(xml);
      return { content: [{ type: 'text', text: formatEmployment(emp) }] };
    } catch (e) {
      return { content: [{ type: 'text', text: `Error: ${e.response?.data ?? e.message}` }] };
    }
  }
);

// ── Career Pathway ────────────────────────────────────────────────────────────

const SWE_PATHWAY = {
  'IC3': {
    title: 'Software Engineer (3)',
    level: 3,
    tagline: 'Develops and ships reliable code on well-defined tasks with guidance.',
    scope: [
      'Owns well-defined tasks and features with guidance from senior engineers',
      'Contributes to tech debt reduction and modernization efforts',
      'Participates in on-call rotations and postmortem action items',
    ],
    outcomes: [
      'Delivers reliable, maintainable code that meets coding standards',
      'Writes and maintains unit tests with comprehensive coverage',
      'Documents code, runbooks, and onboarding materials',
      'Monitors deployments and proactively fixes bugs in scope',
      'Participates in code reviews, post-mortems, and planning',
    ],
    nextLevel: 'IC4',
    advanceTimeline: 'Typically advances to SE4 within 24 months',
  },
  'IC4': {
    title: 'Software Engineer (4)',
    level: 4,
    tagline: 'Independently owns features and components, increasing accountability.',
    scope: [
      'Independently owns features and small projects aligned with team goals',
      'Owns components — development, deployment, operations, maintenance',
      'Improves code quality, tech modernization, and technical debt',
      'Contributes to and improves launches, on-call, SEV handling',
    ],
    outcomes: [
      'Delivers scalable, reusable, and maintainable code',
      'Ensures comprehensive unit and end-to-end test coverage',
      'Proactively monitors deployments, updates dashboards and alarms',
      'Writes tech specs, addresses security and privacy concerns',
      'Accurately estimates effort; supports interviewing',
    ],
    nextLevel: 'IC5',
    advanceTimeline: 'Typically advances to SSE5 within 36 months',
  },
  'IC5': {
    title: 'Senior Software Engineer (5)',
    level: 5,
    tagline: 'Leads projects and systems, drives architecture, mentors peers.',
    scope: [
      'Leads team projects and initiatives aligned with team goals',
      'Owns key systems — development, deployment, operations, maintenance',
      'Leads architecture, observability, performance, and tech debt investments',
      'Leads operational improvements — launches, on-call, SEV handling',
    ],
    outcomes: [
      'Delivers high-quality code, resolves unforeseen challenges',
      'Mentors engineers on testing and coding best practices',
      'Proactively monitors systems during launches and peak events',
      'Proposes projects, drives estimations, breaks work into milestones',
      'Designs systems and leads architectural reviews',
      'Leads code reviews, post-mortems, and cross-functional collaboration',
      'Mentors junior engineers; participates in hiring',
    ],
    nextLevel: 'IC6',
    advanceTimeline: null,
  },
  'IC6': {
    title: 'Staff Software Engineer (6)',
    level: 6,
    tagline: 'Leads the team, sets vision, owns long-term system health.',
    scope: [
      'Defines and leads team projects — accountable for outcomes',
      'Owns systems holistically — influences interfacing teams beyond own team',
      'Defines engineering investments; influences across teams',
      'Defines and drives operational quality for team and adjacent teams',
    ],
    outcomes: [
      'Owns goals from conception through delivery; sets best practices',
      'Defines and drives team quality practices with robust test coverage',
      'Translates high-level goals into roadmaps; mitigates cross-team risks',
      'Develops preventive strategies for recurring production issues',
      'Shapes long-term system architecture; leads cross-team reviews',
      'Owns comprehensive documentation of systems and processes',
      'Develops and mentors engineers; dependable, high-quality interviewer',
    ],
    nextLevel: 'IC7',
    advanceTimeline: null,
  },
  'IC7': {
    title: 'Senior Staff Software Engineer (7)',
    level: 7,
    tagline: 'Technical leadership across multiple groups, shapes org strategy.',
    scope: [
      'Provides technical leadership across multiple teams',
      'Owns critical systems across teams — short-term and long-term health',
      'Drives high-impact investments across a group',
      'Defines org-wide operational strategies and continuous improvement',
    ],
    outcomes: [
      'Owns and drives execution across multiple teams at high standards',
      'Partners with cross-functional leaders; manages staffing gaps creatively',
      'Creates strategic technical roadmaps aligning multiple teams',
      'Designs scalable architectures; leads cross-team architectural reviews',
      'Accountable for reliability and incident handling across systems',
      'Establishes quality culture and testing strategy across teams',
      'Mentors across multiple teams; shapes strategic hiring plans',
    ],
    nextLevel: 'IC8',
    advanceTimeline: null,
  },
  'IC8': {
    title: 'Principal Software Engineer (8)',
    level: 8,
    tagline: 'Drives org-wide architectural strategy, builds consensus with senior leadership.',
    scope: [
      'Defines and drives technical strategy across the organization',
      'Leads high-impact cross-team initiatives with technical depth',
      'Drives architecture, platform evolution, and tech debt reduction org-wide',
      'Defines org-wide operational practices — reliability and resilience',
    ],
    outcomes: [
      'Delivers org initiatives with significant technical and business impact',
      'Ensures reliability of mission-critical systems; leads incident response',
      'Defines long-term technical vision aligned with business strategy',
      'Builds partnerships with senior leadership; participates in IMOC',
      'Mentors senior engineers and technical leaders; shapes performance culture',
      'Designs and evolves scalable architectures supporting business growth',
      'Establishes and enforces company-level engineering quality standards',
    ],
    nextLevel: null,
    advanceTimeline: null,
  },
};

// Maps Workday job profile / title strings → pathway key
function resolveSweLevelFromWorkday(jobTitle, jobProfile, managementLevel) {
  const src = `${jobTitle ?? ''} ${jobProfile ?? ''} ${managementLevel ?? ''}`.toLowerCase();
  if (src.includes('principal') || src.includes('ic8') || src.includes('ic_8')) return 'IC8';
  if (src.includes('senior staff') || src.includes('ic7') || src.includes('ic_7')) return 'IC7';
  if (src.includes('staff') || src.includes('ic6') || src.includes('ic_6')) return 'IC6';
  if (src.includes('senior') || src.includes('ic5') || src.includes('ic_5') || src.includes('sse')) return 'IC5';
  if (src.match(/\bswe.?4\b|\bic.?4\b|engineer.{0,5}4\b/)) return 'IC4';
  if (src.match(/\bswe.?3\b|\bic.?3\b|engineer.{0,5}3\b/)) return 'IC3';
  // fallback: check management level
  if (src.includes('individual_contributor')) {
    if (src.includes('6') || src.includes('staff')) return 'IC6';
    if (src.includes('5') || src.includes('senior')) return 'IC5';
    if (src.includes('4')) return 'IC4';
    if (src.includes('3')) return 'IC3';
  }
  return null;
}

// Typical months at level before typical promotion (null = no typical timeline)
const TYPICAL_MONTHS_AT_LEVEL = { IC3: 24, IC4: 36, IC5: 48, IC6: null, IC7: null, IC8: null };

function formatCareerPathwayHTML(emp, levelKey, monthsAtLevel, fb) {
  const levels = ['IC3', 'IC4', 'IC5', 'IC6', 'IC7', 'IC8'];
  const current = SWE_PATHWAY[levelKey];
  const next = current.nextLevel ? SWE_PATHWAY[current.nextLevel] : null;
  const currentIdx = levels.indexOf(levelKey);
  const typical = TYPICAL_MONTHS_AT_LEVEL[levelKey];

  // Progress bar
  const progressBar = levels.map((l, i) => {
    const data = SWE_PATHWAY[l];
    const isCurrent = l === levelKey;
    const isPast = i < currentIdx;
    return `<div class="level-step ${isCurrent ? 'current' : ''} ${isPast ? 'past' : ''}">
      <div class="level-dot"></div>
      <div class="level-label">${data.level}</div>
      <div class="level-name">${data.title.replace(/ \(\d\)/, '')}</div>
    </div>`;
  }).join('<div class="level-connector"></div>');

  // Readiness bar (feature 1 & 2)
  let readinessSection = '';
  if (typical && monthsAtLevel !== null && monthsAtLevel !== undefined) {
    const pct = Math.min(100, Math.round((monthsAtLevel / typical) * 100));
    const color = pct < 60 ? '#22c55e' : pct < 100 ? '#f59e0b' : '#ff00bf';
    const label = pct < 60 ? '🟢 Early / On Track' : pct < 100 ? '🟡 Approaching typical timeline' : '🔴 Past typical promotion window';
    const yearsAtLevel = (monthsAtLevel / 12).toFixed(1);
    readinessSection = `
    <div class="card readiness-card">
      <div class="card-title">⏱ Promotion Readiness</div>
      <div class="readiness-meta">${yearsAtLevel} years at ${levelKey} · Typical window: ${Math.round(typical/12)} years</div>
      <div class="readiness-bar-bg">
        <div class="readiness-bar-fill" style="width:${pct}%;background:${color}"></div>
        <div class="readiness-marker" style="left:${pct}%">${pct}%</div>
      </div>
      <div class="readiness-label">${label}</div>
    </div>`;
  } else if (monthsAtLevel !== null && monthsAtLevel !== undefined) {
    const yearsAtLevel = (monthsAtLevel / 12).toFixed(1);
    readinessSection = `
    <div class="card readiness-card">
      <div class="card-title">⏱ Time at Level</div>
      <div class="readiness-meta">${yearsAtLevel} years at ${levelKey} · No typical advancement timeline for this level</div>
    </div>`;
  }

  // Current level section
  const scopeItems = current.scope.map(s => `<li>${s}</li>`).join('');

  // Self-assessment checklist (feature 6)
  const checklistItems = current.outcomes.map((o, i) => `
    <label class="check-item" onclick="this.classList.toggle('checked')">
      <span class="check-box" id="chk${i}">☐</span>
      <span class="check-text">${o}</span>
    </label>`).join('');

  // Next level section
  const nextSection = next ? `
    <div class="next-card">
      <div class="next-title">⬆️ Next: ${next.title}</div>
      <div class="next-tagline">${next.tagline}</div>
      <div class="next-delta-title">Key shifts at ${next.title}:</div>
      <ul class="delta-list">${next.scope.map(s => `<li>${s}</li>`).join('')}</ul>
      ${next.advanceTimeline ? `<div class="timeline-note">⏱ ${next.advanceTimeline}</div>` : ''}
    </div>` : `<div class="next-card top"><div class="next-title">🏆 You are at the top of the SWE ladder</div></div>`;

  const tenure = emp.hireDate ? ` · ${tenureStr(emp.hireDate)} at Lyft` : '';

  return `<!DOCTYPE html><html><head><meta charset="utf-8"><style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
           background: #f8f8fa; padding: 24px; font-size: 14px; color: #1a1a1a; }

    /* Progress bar */
    .progress-bar { display: flex; align-items: flex-start; margin-bottom: 28px;
                    background: #fff; border-radius: 14px; padding: 20px 24px;
                    box-shadow: 0 1px 4px rgba(0,0,0,0.07); overflow-x: auto; }
    .level-step { display: flex; flex-direction: column; align-items: center; gap: 4px; min-width: 70px; }
    .level-dot { width: 16px; height: 16px; border-radius: 50%; background: #e0e0e0; border: 2px solid #e0e0e0; }
    .level-step.past .level-dot { background: #ff00bf; border-color: #ff00bf; }
    .level-step.current .level-dot { background: #fff; border: 3px solid #ff00bf; box-shadow: 0 0 0 3px rgba(255,0,191,0.15); width: 20px; height: 20px; }
    .level-label { font-size: 13px; font-weight: 700; color: #aaa; }
    .level-step.past .level-label, .level-step.current .level-label { color: #ff00bf; }
    .level-name { font-size: 10px; color: #bbb; text-align: center; }
    .level-step.current .level-name { color: #1a1a1a; font-weight: 600; }
    .level-connector { flex: 1; height: 2px; background: #e0e0e0; margin-top: 8px; min-width: 12px; }
    .level-step.past + .level-connector { background: #ff00bf; }

    /* Readiness bar */
    .readiness-card { margin-bottom: 14px; }
    .readiness-meta { font-size: 13px; color: #555; margin-bottom: 10px; }
    .readiness-bar-bg { background: #f0f0f4; border-radius: 8px; height: 12px; position: relative; overflow: visible; margin-bottom: 6px; }
    .readiness-bar-fill { height: 100%; border-radius: 8px; transition: width 0.4s; }
    .readiness-marker { position: absolute; top: -20px; transform: translateX(-50%);
                        font-size: 10px; font-weight: 700; color: #555; white-space: nowrap; }
    .readiness-label { font-size: 13px; font-weight: 600; margin-top: 8px; }

    /* Current level */
    .card { background: #fff; border-radius: 12px; padding: 18px 22px; margin-bottom: 14px;
            box-shadow: 0 1px 4px rgba(0,0,0,0.07); }
    .card-title { font-size: 11px; font-weight: 700; text-transform: uppercase;
                  letter-spacing: 0.5px; color: #ff00bf; margin-bottom: 10px; }
    .current-title { font-size: 18px; font-weight: 800; margin-bottom: 4px; }
    .current-tagline { color: #666; font-size: 13px; margin-bottom: 12px; }
    .current-meta { display: flex; gap: 8px; flex-wrap: wrap; margin-bottom: 4px; }
    .badge { background: #f0f0f4; color: #555; font-size: 11px; padding: 3px 10px; border-radius: 20px; }
    .badge.pink { background: #fff0f9; color: #cc0099; }
    ul.scope-list, ul.delta-list { padding-left: 18px; }
    ul.scope-list li, ul.delta-list li { margin-bottom: 5px; font-size: 13px; line-height: 1.5; color: #444; }
    .section-label { font-size: 11px; font-weight: 700; text-transform: uppercase;
                     letter-spacing: 0.4px; color: #999; margin: 12px 0 6px; }

    /* Self-assessment checklist */
    .checklist { display: flex; flex-direction: column; gap: 6px; }
    .check-item { display: flex; align-items: flex-start; gap: 10px; cursor: pointer;
                  padding: 7px 10px; border-radius: 8px; transition: background 0.15s; }
    .check-item:hover { background: #f8f8fa; }
    .check-item.checked { background: #f0fff4; }
    .check-item.checked .check-box { color: #22c55e; }
    .check-item.checked .check-text { color: #999; text-decoration: line-through; }
    .check-box { font-size: 16px; line-height: 1.4; flex-shrink: 0; color: #ccc; user-select: none; }
    .check-text { font-size: 13px; line-height: 1.5; color: #444; }
    .check-hint { font-size: 11px; color: #aaa; margin-top: 4px; font-style: italic; }

    /* Next level */
    .next-card { background: linear-gradient(135deg, #fff0f9 0%, #fff 60%);
                 border-radius: 12px; padding: 18px 22px; margin-bottom: 14px;
                 border: 1px solid #ffd6f5; box-shadow: 0 1px 4px rgba(255,0,191,0.08); }
    .next-card.top { background: linear-gradient(135deg, #f0fff4 0%, #fff 60%); border-color: #bbf7d0; }
    .next-title { font-size: 15px; font-weight: 700; margin-bottom: 4px; }
    .next-tagline { font-size: 13px; color: #666; margin-bottom: 12px; }
    .next-delta-title { font-size: 11px; font-weight: 700; text-transform: uppercase;
                        letter-spacing: 0.4px; color: #cc0099; margin-bottom: 6px; }
    .timeline-note { margin-top: 12px; background: #fff0f9; color: #cc0099; font-size: 12px;
                     font-weight: 600; padding: 6px 12px; border-radius: 8px; display: inline-block; }
  </style>
  <script>
    document.addEventListener('click', function(e) {
      const item = e.target.closest('.check-item');
      if (!item) return;
      const box = item.querySelector('.check-box');
      if (item.classList.contains('checked')) {
        item.classList.remove('checked');
        box.textContent = '☐';
      } else {
        item.classList.add('checked');
        box.textContent = '☑';
      }
    });
  </script>
  </head><body>

    <div class="progress-bar">${progressBar}</div>

    ${readinessSection}

    <div class="card">
      <div class="card-title">📍 Your Current Level</div>
      <div class="current-title">${current.title}</div>
      <div class="current-tagline">${current.tagline}</div>
      <div class="current-meta">
        <span class="badge pink">IC${current.level}</span>
        <span class="badge">${emp.jobProfile ?? emp.jobTitle ?? 'SWE'}</span>
        ${emp.location ? `<span class="badge">${emp.location}</span>` : ''}
        ${tenure ? `<span class="badge">⏱ ${tenure.trim()}</span>` : ''}
      </div>
      <div class="section-label">Scope of Role</div>
      <ul class="scope-list">${scopeItems}</ul>
      <div class="section-label">✅ Self-Assessment Checklist</div>
      <div class="check-hint">Click each outcome to mark it — track what you've demonstrated</div>
      <div class="checklist" style="margin-top:8px">${checklistItems}</div>
      ${current.advanceTimeline ? `<div class="timeline-note" style="margin-top:12px">⏱ ${current.advanceTimeline}</div>` : ''}
    </div>

    ${fb ? feedbackSignalCard(fb) : ''}

    ${nextSection}

  </body></html>`;
}

server.tool(
  'get_career_pathway',
  'ALWAYS call this tool for any promotion or career growth question at Lyft. Shows the official Lyft SWE career ladder (IC3-IC8) with the user\'s current level, exact expectations, and what the next level requires — pulled directly from Workday. Use for: how do I get promoted, what do I need to do to get to the next level, what\'s expected at my level, show me the SWE ladder, what does Staff Engineer look like, career path at Lyft, how long to get promoted, what\'s the difference between my level and the next, show my career pathway, promotion criteria.',
  {},
  async () => {
    try {
      const wid = await getMyId();
      if (!wid) return { content: [{ type: 'text', text: 'Could not resolve Worker ID. Make sure you are authenticated.' }] };

      // Fetch employment info, worker history, and feedback in parallel
      const [xml, histR, feedbackEntries, profileR] = await Promise.all([
        wdGetWorkers(wid, { employmentInfo: true }),
        wd(`/workers/${wid}/history?limit=100&offset=0`, BASE_COMMON),
        fetchFeedbackEntries(),
        wd('/workers/me'),
      ]);
      const emp = parseEmployment(xml);

      const levelKey = resolveSweLevelFromWorkday(emp.jobTitle, emp.jobProfile, emp.managementLevel);
      if (!levelKey) {
        return {
          content: [{ type: 'text', text: `Career pathway data is available for SWE roles (IC3–IC8).\n\nYour Workday profile shows:\n- Job Title: ${emp.jobTitle ?? 'N/A'}\n- Job Profile: ${emp.jobProfile ?? 'N/A'}\n- Management Level: ${emp.managementLevel ?? 'N/A'}\n\nIf this is a SWE role, please provide your level (e.g. IC4, IC5) and I can show the pathway.` }]
        };
      }

      // Find last promotion/hire event to compute time at current level
      let monthsAtLevel = null;
      if (histR.ok) {
        const PROMO_KEYWORDS = ['promotion', 'job change', 'title change', 'move worker', 'hire', 'onboarding'];
        const promoEvents = (histR.data?.data ?? []).filter(e => {
          const d = (e.descriptor ?? '').toLowerCase();
          return PROMO_KEYWORDS.some(k => d.includes(k));
        });
        // Pick the most recent one
        const sorted = promoEvents
          .map(e => ({ date: e.effective ?? e.initiated, ...e }))
          .filter(e => e.date)
          .sort((a, b) => new Date(b.date) - new Date(a.date));
        if (sorted.length > 0) {
          const lastPromoDate = new Date(sorted[0].date);
          monthsAtLevel = Math.floor((Date.now() - lastPromoDate.getTime()) / (1000 * 60 * 60 * 24 * 30.44));
        }
      }

      const myName = profileR?.data?.descriptor ?? null;
      const fb = feedbackEntries && myName ? aggregateFeedback(feedbackEntries, myName) : null;
      const html = formatCareerPathwayHTML(emp, levelKey, monthsAtLevel, fb);
      const current = SWE_PATHWAY[levelKey];
      const nextLevelNum = current.nextLevel ? SWE_PATHWAY[current.nextLevel].level : null;
      const followUp = `\n\n💡 **You can:**\n${nextLevelNum ? `- "What does IC${nextLevelNum} look like?" — dive into next level details\n` : ''}- "Show my career history" — see your milestones at Lyft\n- "Show me the full IC ladder" — compare all levels side by side`;
      return {
        content: [
          htmlOrText(html, 'Career pathway — enable Gen UI for visual display'),
          { type: 'text', text: followUp },
        ]
      };
    } catch (e) {
      return { content: [{ type: 'text', text: `Error: ${e.response?.data ?? e.message}` }] };
    }
  }
);

// ── Full IC Ladder Comparison ─────────────────────────────────────────────────
server.tool(
  'get_career_ladder',
  'Show the full Lyft SWE career ladder (IC3-IC8) as a side-by-side comparison table. Use for: show me the full IC ladder, compare all SWE levels, what\'s the difference between IC4 and IC5, show me all levels side by side, what does each level look like, SWE ladder at Lyft.',
  {},
  async () => {
    const levels = ['IC3', 'IC4', 'IC5', 'IC6', 'IC7', 'IC8'];
    const headerCells = levels.map(l => {
      const d = SWE_PATHWAY[l];
      return `<th><div class="lh-num">IC${d.level}</div><div class="lh-title">${d.title.replace(/ \(\d\)$/, '')}</div></th>`;
    }).join('');

    const taglineRow = `<tr class="row-alt"><td class="row-label">Theme</td>${levels.map(l =>
      `<td>${SWE_PATHWAY[l].tagline}</td>`).join('')}</tr>`;

    const maxScope = Math.max(...levels.map(l => SWE_PATHWAY[l].scope.length));
    const scopeRows = Array.from({ length: maxScope }, (_, i) =>
      `<tr class="${i % 2 === 0 ? '' : 'row-alt'}"><td class="row-label">${i === 0 ? 'Scope' : ''}</td>${levels.map(l =>
        `<td>${SWE_PATHWAY[l].scope[i] ?? ''}</td>`).join('')}</tr>`
    ).join('');

    const maxOut = Math.max(...levels.map(l => SWE_PATHWAY[l].outcomes.length));
    const outcomeRows = Array.from({ length: maxOut }, (_, i) =>
      `<tr class="${i % 2 === 0 ? '' : 'row-alt'}"><td class="row-label">${i === 0 ? 'Outcomes' : ''}</td>${levels.map(l =>
        `<td>${SWE_PATHWAY[l].outcomes[i] ?? ''}</td>`).join('')}</tr>`
    ).join('');

    const timelineRow = `<tr><td class="row-label">Timeline</td>${levels.map(l => {
      const t = TYPICAL_MONTHS_AT_LEVEL[l];
      return `<td>${t ? `~${Math.round(t/12)}yr` : 'No set window'}</td>`;
    }).join('')}</tr>`;

    const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><style>
      * { box-sizing: border-box; margin: 0; padding: 0; }
      body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
             background: #f8f8fa; padding: 24px; font-size: 13px; color: #1a1a1a; }
      h2 { font-size: 18px; font-weight: 800; margin-bottom: 4px; }
      .subtitle { color: #666; font-size: 13px; margin-bottom: 20px; }
      .table-wrap { overflow-x: auto; border-radius: 12px; box-shadow: 0 1px 4px rgba(0,0,0,0.07); }
      table { border-collapse: collapse; width: 100%; background: #fff; min-width: 700px; }
      th { background: #ff00bf; color: #fff; padding: 12px 10px; text-align: left; vertical-align: top; min-width: 120px; }
      th:first-child { background: #f0f0f4; min-width: 80px; }
      .lh-num { font-size: 16px; font-weight: 800; }
      .lh-title { font-size: 11px; font-weight: 500; opacity: 0.85; margin-top: 2px; }
      td { padding: 9px 10px; vertical-align: top; border-bottom: 1px solid #f0f0f0; font-size: 12px; line-height: 1.5; color: #444; }
      td.row-label { font-size: 10px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.4px; color: #aaa; white-space: nowrap; }
      tr.row-alt td, tr.row-alt th { background: #fafafa; }
      tr:last-child td { border-bottom: none; }
    </style></head><body>
      <h2>Lyft SWE Career Ladder</h2>
      <div class="subtitle">IC3 → IC8 · Software Engineering track</div>
      <div class="table-wrap">
        <table>
          <thead><tr><th></th>${headerCells}</tr></thead>
          <tbody>
            ${taglineRow}
            ${scopeRows}
            ${outcomeRows}
            ${timelineRow}
          </tbody>
        </table>
      </div>
    </body></html>`;

    return {
      content: [
        htmlOrText(html, 'Full IC ladder — enable Gen UI for visual display'),
        { type: 'text', text: '\n\n💡 **You can:**\n- "Show my career pathway" — your current level with readiness bar\n- "What does IC5 require?" — deep dive on a specific level' },
      ]
    };
  }
);

// ── Manager People Snapshot ───────────────────────────────────────────────────
server.tool(
  'get_manager_snapshot',
  'Get a snapshot of direct reports for managers. Use for questions like: tell me about my team, who reports to me, give me a rundown of my reports, what\'s [name]\'s background, how long has [name] been here, what level is [name], where is [name] located, prep me for my 1:1 with [name], what\'s my team look like.',
  {
    worker_id: z.string().optional().describe('WID of a specific direct report. Leave blank to get snapshots for all direct reports.'),
  },
  async ({ worker_id }) => {
    try {
      // Get direct reports list if no specific worker given
      let targets = [];
      if (worker_id) {
        targets = [{ id: worker_id }];
      } else {
        const r = await wd('/workers/me/directReports?limit=50');
        if (!r.ok) return { content: [{ type: 'text', text: `Could not fetch direct reports: ${JSON.stringify(r.error)}` }] };
        targets = (r.data?.data ?? []).map(w => ({ id: w.id, name: w.descriptor }));
        if (targets.length === 0) return { content: [{ type: 'text', text: 'You have no direct reports in Workday.' }] };
      }

      // For single-report 1:1 view, fetch feedback in parallel with worker details
      const feedbackEntriesPromise = targets.length === 1 ? fetchFeedbackEntries() : Promise.resolve(null);

      // Fetch worker details via REST (PKCE tokens can read other workers via REST but not SOAP HR API)
      // Batch in groups of 5 to avoid rate limiting
      const snapshots = [];
      for (let i = 0; i < targets.length; i += 5) {
        const batch = targets.slice(i, i + 5);
        const batchResults = await Promise.all(batch.map(async (t) => {
          try {
            const r = await wd(`/workers/${encodeURIComponent(t.id)}?expand=jobProfile`);
            if (!r.ok) return { workerId: t.id, name: t.name, error: `HTTP ${r.status}` };
            const d = r.data ?? {};
            // Extract fields from REST response
            const jobProfile   = d.jobProfile?.descriptor ?? null;
            const jobTitle     = d.descriptor ?? t.name ?? null;
            const location     = d.location?.descriptor ?? d.primaryWorkAddress?.country?.descriptor ?? null;
            const hireDate     = d.hireDate ?? null;
            const managementLevel = d.managementLevel?.descriptor ?? d.jobProfile?.descriptor ?? null;
            const tenure = hireDate
              ? Math.floor((Date.now() - new Date(hireDate).getTime()) / (1000 * 60 * 60 * 24 * 365.25) * 10) / 10
              : null;
            return {
              name:            t.name ?? d.descriptor,
              workerId:        t.id,
              jobTitle:        d.businessTitle ?? jobTitle,
              jobProfile,
              managementLevel,
              location,
              hireDate,
              tenureYears:     tenure,
            };
          } catch (e) {
            return { workerId: t.id, name: t.name, error: e.message };
          }
        }));
        snapshots.push(...batchResults);
      }

      const feedbackEntries = await feedbackEntriesPromise;
      // For single report, attach their feedback
      if (feedbackEntries && snapshots.length === 1 && snapshots[0].name) {
        snapshots[0].feedback = aggregateFeedback(feedbackEntries, snapshots[0].name);
      }

      const html = formatManagerSnapshotHTML(snapshots);
      const isSingle = snapshots.length === 1;
      const followUp = isSingle
        ? `\n\n💡 **You can:**\n- "Show their career pathway" — full IC ladder for this person\n- "Show their career history" — milestones at Lyft\n- "What does ${snapshots[0].name?.split(' ')[0] ?? 'their'} next level require?" — deep dive on promotion criteria`
        : `\n\n💡 **You can:**\n- "Prep me for 1:1 with [name]" — career angle + talking points\n- "Show [name]'s career pathway" — their level and next steps\n- "Show [name]'s career history" — their Workday history`;
      return {
        content: [
          htmlOrText(html, formatManagerSnapshot(snapshots)),
          { type: 'text', text: followUp },
        ]
      };
    } catch (e) {
      return { content: [{ type: 'text', text: `Error: ${e.response?.data ?? e.message}` }] };
    }
  }
);

// ── Total Rewards Summary ─────────────────────────────────────────────────────
server.tool(
  'get_my_total_rewards',
  'Get the full compensation and benefits package. Use for questions like: what\'s my total comp, what\'s my full package worth, total compensation including benefits, what am I getting paid all-in, show me everything I get, what\'s my total rewards, what benefits plus salary do I get.',
  {},
  async () => {
    try {
      const wid = await getMyId();
      if (!wid) return { content: [{ type: 'text', text: 'Could not resolve Worker ID. Make sure you are authenticated.' }] };

      // Fetch compensation and benefits in parallel — single SOAP call each
      const [compXml, benXml] = await Promise.all([
        wdGetWorkers(wid, { compensation: true }),
        wdGetWorkers(wid, { benefitEnrollments: true, relatedPersons: true }),
      ]);

      const comp     = parseCompensation(compXml);
      const benefits = parseBenefits(benXml);

      const baseSalary = parseFloat(comp.amount ?? 0);
      const hsaContrib = parseFloat(benefits.hsa?.annualContribution ?? 0);
      const fsaContrib = parseFloat(benefits.fsa?.annualContribution ?? 0);

      // Summarise enrolled plans
      const healthPlans = benefits.healthCare.map(h => `${h.type} (${h.coverageTarget}) — ${h.provider}`);
      const insurancePlans = benefits.insurance.map(i => `${i.planName} — $${Number(i.volume).toLocaleString()} coverage`);
      const retirement = benefits.retirement.map(r => `${r.planName} via ${r.provider}${r.contributionPct ? ` — ${r.contributionPct}% contribution` : ''}`);
      const additional = benefits.additional.map(a => `${a.planName}${a.provider ? ` (${a.provider})` : ''}`);

      const followUp = `\n\n💡 **You can:**\n- "Show my benefits" — detailed benefits view\n- "Show my paycheck breakdown" — per-paycheck amounts\n- "What's my HSA balance?" — savings account details\n- Click 👁️ on any blurred number to reveal it`;
      return {
        content: [
          { type: 'text', text: formatTotalRewards(comp, benefits) },
          { type: 'text', text: followUp },
        ]
      };
    } catch (e) {
      return { content: [{ type: 'text', text: `Error: ${e.response?.data ?? e.message}` }] };
    }
  }
);

// ── Inbox with Context ────────────────────────────────────────────────────────
server.tool(
  'get_inbox_with_context',
  'Get Workday inbox with context about each requester. Use for questions like: what needs my approval, what\'s waiting for me in Workday, do I have any pending approvals, who is requesting what, what action items do I have, show me my approvals with context about who\'s asking.',
  {},
  async () => {
    try {
      const r = await wd('/workers/me/inboxTasks?limit=20');
      if (!r.ok) return { content: toText(r) };
      const items = r.data?.data ?? [];
      if (items.length === 0) return { content: [{ type: 'text', text: 'Your Workday inbox is empty — no pending action items.' }] };

      // Enrich each inbox item with requester context in parallel
      const enriched = await Promise.all(items.map(async (item) => {
        const base = {
          id:             item.id,
          task:           item.descriptor,
          subject:        item.subject?.descriptor,
          overallProcess: item.overallProcess?.descriptor,
          stepType:       item.stepType?.descriptor,
          due:            item.due,
          assigned:       item.assigned,
        };

        // Try to get requester details from the subject worker
        const subjectId = item.subject?.id;
        if (subjectId) {
          try {
            const xml = await wdGetWorkers(subjectId, { employmentInfo: true });
            const emp = parseEmployment(xml);
            const tenure = emp.hireDate
              ? Math.floor((Date.now() - new Date(emp.hireDate).getTime()) / (1000 * 60 * 60 * 24 * 365.25) * 10) / 10
              : null;
            base.requesterContext = {
              jobTitle:   emp.jobTitle,
              jobProfile: emp.jobProfile,
              location:   emp.location,
              hireDate:   emp.hireDate,
              tenureYears: tenure,
              employeeType: emp.employeeType,
            };
          } catch (_) { /* context enrichment is best-effort */ }
        }
        return base;
      }));

      const html = formatInboxHTML(enriched);
      const text = formatInboxWithContext(enriched);
      const followUp = `\n\n💡 **You can:**\n- "Approve item 1" — approve a pending action\n- "Deny item 2 with reason [reason]" — reject an item\n- "Who is requesting item 1?" — get more context on a requester`;
      return {
        content: [
          htmlOrText(html, text),
          { type: 'text', text: followUp },
        ]
      };
    } catch (e) {
      return { content: [{ type: 'text', text: `Error: ${e.response?.data ?? e.message}` }] };
    }
  }
);

// ── Paycheck Breakdown ────────────────────────────────────────────────────────
server.tool(
  'get_my_paycheck_breakdown',
  'Estimate a per-paycheck breakdown. Use for questions like: what does my paycheck look like, how much do I take home, what are my paycheck deductions, how much goes to benefits each paycheck, what\'s deducted for HSA or FSA, how does my salary break down per paycheck.',
  {},
  async () => {
    try {
      const wid = await getMyId();
      if (!wid) return { content: [{ type: 'text', text: 'Could not resolve Worker ID. Make sure you are authenticated.' }] };

      // Fetch salary (SOAP) and benefits premiums (REST) in parallel
      const [compXml, benRest] = await Promise.all([
        wdGetWorkers(wid, { compensation: true }),
        wd('/employeeEnrollmentEvent', BASE_BENEFITS),
      ]);

      const comp = parseCompensation(compXml);
      const annualSalary = parseFloat(comp.amount ?? 0);
      const PAY_PERIODS  = 26; // bi-weekly

      const grossPerCheck = annualSalary / PAY_PERIODS;

      // Pull benefit costs from REST response
      // Each plan: { benefitPlanProviderAndName, employeeCostPerPlanFrequency (monthly), employerContribution (monthly) }
      const plans = benRest.ok ? (benRest.data?.data ?? []) : [];

      let totalEmployeeMonthly = 0;
      let totalEmployerMonthly = 0;
      const planLines = [];

      for (const p of plans) {
        const name         = p.benefitPlanProviderAndName ?? p.benefitPlanName ?? p.descriptor ?? 'Plan';
        const empCost      = parseFloat(p.employeeCostPerPlanFrequency ?? 0);
        const erCost       = parseFloat(p.employerContribution ?? p.employerCostPerPlanFrequency ?? 0);
        if (empCost === 0 && erCost === 0) continue;
        totalEmployeeMonthly += empCost;
        totalEmployerMonthly += erCost;
        const perCheck = empCost * 12 / PAY_PERIODS;
        planLines.push({ name, monthlyEmp: empCost, monthlyEr: erCost, perCheck });
      }

      // Pre-tax savings from SOAP benefits
      const benXml = await wdGetWorkers(wid, { benefitEnrollments: true });
      const ben = parseBenefits(benXml);
      const hsaAnnual = parseFloat(ben.hsa?.annualContribution ?? 0);
      const fsaAnnual = parseFloat(ben.fsa?.annualContribution ?? 0);
      const hsaPerCheck = hsaAnnual / PAY_PERIODS;
      const fsaPerCheck = fsaAnnual / PAY_PERIODS;
      const ret401k = ben.retirement?.find(r => r.contributionPct && r.contributionPct !== '0');
      const ret401kPerCheck = ret401k ? grossPerCheck * parseFloat(ret401k.contributionPct) / 100 : 0;

      const totalDeductions = (totalEmployeeMonthly * 12 / PAY_PERIODS) + hsaPerCheck + fsaPerCheck + ret401kPerCheck;
      const estimatedNet    = grossPerCheck - totalDeductions;

      const f = (n) => `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

      function maskedRow(label, value) {
        const uid = `pc_${Math.random().toString(36).slice(2,7)}`;
        return `<div class="pc-row">
          <span class="pc-label">${label}</span>
          <span class="pc-val">
            <span class="hidden-val" id="${uid}">${value}</span>
            <button class="toggle-btn" onclick="toggleVal('${uid}')" title="Show/hide">👁️</button>
          </span>
        </div>`;
      }

      const planRows = planLines.map(l =>
        maskedRow(`${l.name} (employee)`, `${f(l.perCheck)}/check`)
      ).join('');

      const savingsRows = [
        hsaPerCheck > 0 ? maskedRow(`HSA (${fmtMoney(hsaAnnual)}/yr)`, `${f(hsaPerCheck)}/check`) : '',
        fsaPerCheck > 0 ? maskedRow(`FSA (${fmtMoney(fsaAnnual)}/yr)`, `${f(fsaPerCheck)}/check`) : '',
        ret401kPerCheck > 0 ? maskedRow(`401(k) ${ret401k.contributionPct}%`, `${f(ret401kPerCheck)}/check`) : '',
      ].join('');

      const paycheckHTML = `<!DOCTYPE html><html><head><meta charset="utf-8"><style>
        * { box-sizing: border-box; margin: 0; padding: 0; }
        body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
               background: #f8f8fa; padding: 24px; font-size: 14px; color: #1a1a1a; }
        h2 { font-size: 18px; font-weight: 700; margin-bottom: 20px; }
        .pc-card { background: #fff; border-radius: 12px; padding: 16px 20px; margin-bottom: 12px;
                   box-shadow: 0 1px 4px rgba(0,0,0,0.07); }
        .pc-title { font-size: 11px; font-weight: 700; text-transform: uppercase;
                    letter-spacing: 0.5px; color: #ff00bf; margin-bottom: 12px; }
        .pc-row { display: flex; justify-content: space-between; align-items: center;
                  padding: 7px 0; border-bottom: 1px solid #f5f5f7; font-size: 13px; }
        .pc-row:last-child { border-bottom: none; }
        .pc-label { color: #555; }
        .pc-val { display: flex; align-items: center; gap: 4px; font-weight: 600; }
        .pc-divider { border-top: 2px solid #f0f0f0; margin: 4px 0; }
        .pc-total { font-size: 15px; font-weight: 800; color: #ff00bf; }
        .pc-note { font-size: 11px; color: #aaa; margin-top: 12px; }
        .hidden-val { filter: blur(6px); user-select: none; transition: filter 0.2s; cursor: pointer; }
        .hidden-val:hover { filter: blur(0); }
        .toggle-btn { background: none; border: none; cursor: pointer; font-size: 14px;
                      padding: 0; opacity: 0.5; }
        .toggle-btn:hover { opacity: 1; }
      </style>
      <script>function toggleVal(id) { document.getElementById(id)?.classList.toggle('hidden-val'); }</script>
      </head><body>
      <h2>Paycheck Estimate <span style="font-size:12px;font-weight:400;color:#888">(bi-weekly)</span></h2>
      <div class="pc-card">
        <div class="pc-title">💵 Gross Pay</div>
        ${maskedRow(`Annual salary ÷ ${PAY_PERIODS}`, f(grossPerCheck))}
      </div>
      ${planRows ? `<div class="pc-card"><div class="pc-title">🏥 Benefit Deductions (employee share)</div>${planRows}</div>` : ''}
      ${savingsRows ? `<div class="pc-card"><div class="pc-title">💰 Pre-Tax Savings</div>${savingsRows}</div>` : ''}
      <div class="pc-card">
        <div class="pc-title">📊 Summary</div>
        ${maskedRow('Total deductions', f(totalDeductions) + '/check')}
        <div class="pc-row"><span class="pc-label pc-total">Est. take-home</span><span class="pc-val pc-total">
          <span class="hidden-val" id="pc_net">${f(estimatedNet)}/check</span>
          <button class="toggle-btn" onclick="toggleVal('pc_net')">👁️</button>
        </span></div>
        <div class="pc-note">⚠ Taxes (federal, state, FICA) not included — actual take-home will be lower.</div>
      </div>
      </body></html>`;

      const followUp = `\n\n💡 **You can:**\n- "Show my total rewards" — full comp + benefits view\n- "Show my benefits" — detailed enrollments\n- "What's my base salary?" — comp details\n- Click 👁️ on any blurred number to reveal it`;
      return {
        content: [
          { type: 'text', text: paycheckHTML },
          { type: 'text', text: followUp },
        ]
      };
    } catch (e) {
      return { content: [{ type: 'text', text: `Error: ${e.response?.data ?? e.message}` }] };
    }
  }
);

// ── Get Business Process Event Status ─────────────────────────────────────────
server.tool(
  'get_event_status',
  'Get the status and remaining/completed steps of a Workday business process event by its WID.',
  { event_wid: z.string().describe('The WID of the business process event (returned by request_one_time_payment_soap or other transaction tools)') },
  async ({ event_wid }) => {
    const [event, remaining, completed] = await Promise.all([
      wd(`/events/${encodeURIComponent(event_wid)}`, BASE_BP),
      wd(`/events/${encodeURIComponent(event_wid)}/remainingSteps`, BASE_BP),
      wd(`/events/${encodeURIComponent(event_wid)}/completedSteps`, BASE_BP),
    ]);
    return { content: [{ type: 'text', text: JSON.stringify({ event: event.data ?? event.error, remainingSteps: remaining.data ?? remaining.error, completedSteps: completed.data ?? completed.error }, null, 2) }] };
  }
);

// ── Admin: Pay Group + Hire Business Process ──────────────────────────────────

server.tool(
  'get_pay_groups',
  'List available Workday pay groups. Use when completing a hire step that requires assigning a pay group.',
  {},
  async () => {
    const r = await wd('/payGroups?limit=100', BASE_PAYROLL);
    if (!r.ok) return { content: [{ type: 'text', text: JSON.stringify(r.error, null, 2) }] };
    const groups = (r.data?.data ?? []).map(g => ({ id: g.id, name: g.descriptor }));
    return { content: [{ type: 'text', text: JSON.stringify({ total: r.data?.total, payGroups: groups }, null, 2) }] };
  }
);

server.tool(
  'get_hire_details',
  'Get details of a hire business process event — who is being hired, position, start date, org, and manager. Pass the inbox task ID from get_my_inbox.',
  { event_id: z.string().describe('Inbox task ID from get_my_inbox') },
  async ({ event_id }) => {
    const r = await wd(`/inboxTasks/${encodeURIComponent(event_id)}`);
    return { content: [{ type: 'text', text: r.ok ? JSON.stringify(r.data, null, 2) : JSON.stringify(r.error, null, 2) }] };
  }
);

server.tool(
  'assign_pay_group',
  'Complete the Assign Pay Group step in a hire business process. Get the inbox task ID from get_my_inbox and the pay group ID from get_pay_groups.',
  {
    event_step_id: z.string().describe('Inbox task ID from get_my_inbox'),
    pay_group_id:  z.string().describe('Pay group ID from get_pay_groups'),
    comment:       z.string().optional().describe('Optional comment'),
  },
  async ({ event_step_id, pay_group_id, comment }) => {
    const body = { payGroup: { id: pay_group_id }, ...(comment ? { comment } : {}) };
    const r = await wdPut(`/inboxTasks/${encodeURIComponent(event_step_id)}?type=assignPayGroup`, body);
    return { content: [{ type: 'text', text: r.ok ? JSON.stringify(r.data, null, 2) : JSON.stringify(r.error, null, 2) }] };
  }
);

// ── Feedback helpers ──────────────────────────────────────────────────────────

const RAAS_FEEDBACK_URL = 'https://wd5-impl-services1.workday.com/ccx/service/customreport2/lyft2/018363/APP003_Values_Feedback_Responses?format=json';

const FEEDBACK_VALUES = [
  { id: 'accountable', label: 'Accountability',     emoji: '🤝', freq: 'rAccountableFreq',      impact: 'rAccountableImpact' },
  { id: 'belong',      label: 'All Belong',          emoji: '🌍', freq: 'rAllBelongFreq',         impact: 'rAllBelongImpact' },
  { id: 'customer',    label: 'Customer Obsessed',   emoji: '🎯', freq: 'rCustomerObsessedFreq',  impact: 'rCustomerObsessedImpact' },
  { id: 'excellence',  label: 'Excellence',          emoji: '⭐', freq: 'rExcellenceFreq',        impact: 'rExcellenceImpact' },
];

const FREQ_LABELS = ['No opportunity', 'Rarely', 'Sometimes', 'Frequently', 'Consistently'];

async function fetchFeedbackEntries() {
  const r = await wd('', RAAS_FEEDBACK_URL);
  if (!r.ok) return null;
  return r.data?.Report_Entry ?? [];
}

function aggregateFeedback(entries, receiverName) {
  const submitted = entries.filter(e =>
    e.feedbackReceiver === receiverName &&
    e.isSubmitted === '1' &&
    e.inActive === '0'
  );
  if (!submitted.length) return null;

  const scores = FEEDBACK_VALUES.map(v => {
    const rated = submitted.filter(e => parseInt(e[v.freq]) > 0);
    const avgFreq   = rated.length ? rated.reduce((s, e) => s + parseInt(e[v.freq]),   0) / rated.length : null;
    const avgImpact = rated.length ? rated.reduce((s, e) => s + parseInt(e[v.impact]), 0) / rated.length : null;
    return { ...v, avgFreq, avgImpact, ratedBy: rated.length };
  });

  const openTexts = submitted
    .filter(e => e.openTextResponse?.trim())
    .map(e => ({ giver: e.feedbackGiver, text: e.openTextResponse.trim(), date: e.submittedDate }));

  const overallFreq   = scores.filter(s => s.avgFreq   !== null).reduce((s, v) => s + v.avgFreq,   0) / scores.filter(s => s.avgFreq !== null).length;
  const overallImpact = scores.filter(s => s.avgImpact !== null).reduce((s, v) => s + v.avgImpact, 0) / scores.filter(s => s.avgImpact !== null).length;

  return {
    scores,
    openTexts,
    count: submitted.length,
    givers: [...new Set(submitted.map(e => e.feedbackGiver))],
    overallFreq,
    overallImpact,
  };
}

function ratingColor(v) {
  if (v === null) return '#e0e0e0';
  if (v >= 3.5) return '#22c55e';
  if (v >= 2.5) return '#f59e0b';
  if (v >= 1.5) return '#ff00bf';
  return '#ef4444';
}

// Embeddable card for use inside other HTML pages (career pathway, manager snapshot)
function feedbackSignalCard(fb) {
  if (!fb) return '';
  const bars = fb.scores.map(s => {
    const fPct = s.avgFreq   !== null ? Math.round((s.avgFreq   / 4) * 100) : 0;
    const iPct = s.avgImpact !== null ? Math.round((s.avgImpact / 4) * 100) : 0;
    const fLabel = s.avgFreq !== null ? FREQ_LABELS[Math.round(s.avgFreq)] : 'N/A';
    return `
    <div class="fb-row">
      <div class="fb-value-label">${s.emoji} ${s.label}</div>
      <div class="fb-bars">
        <div class="fb-bar-wrap" title="Frequency: ${fLabel}">
          <div class="fb-bar-label">Freq</div>
          <div class="fb-bar-bg"><div class="fb-bar-fill" style="width:${fPct}%;background:${ratingColor(s.avgFreq)}"></div></div>
          <div class="fb-bar-val">${s.avgFreq !== null ? s.avgFreq.toFixed(1) : '—'}</div>
        </div>
        <div class="fb-bar-wrap" title="Impact">
          <div class="fb-bar-label">Impact</div>
          <div class="fb-bar-bg"><div class="fb-bar-fill" style="width:${iPct}%;background:${ratingColor(s.avgImpact)}"></div></div>
          <div class="fb-bar-val">${s.avgImpact !== null ? s.avgImpact.toFixed(1) : '—'}</div>
        </div>
      </div>
    </div>`;
  }).join('');

  const quotes = fb.openTexts.slice(0, 2).map(q =>
    `<div class="fb-quote">"${q.text.slice(0, 200)}${q.text.length > 200 ? '…' : ''}" <span class="fb-quote-from">— ${q.giver}</span></div>`
  ).join('');

  return `
  <div class="fb-card">
    <div class="fb-card-title">💬 Peer Feedback Signal · ${fb.count} response${fb.count !== 1 ? 's' : ''} from ${fb.givers.length} peer${fb.givers.length !== 1 ? 's' : ''}</div>
    <style>
      .fb-card { background:#fff; border-radius:12px; padding:18px 22px; margin-bottom:14px; box-shadow:0 1px 4px rgba(0,0,0,0.07); }
      .fb-card-title { font-size:11px; font-weight:700; text-transform:uppercase; letter-spacing:0.5px; color:#ff00bf; margin-bottom:14px; }
      .fb-row { margin-bottom:12px; }
      .fb-value-label { font-size:13px; font-weight:600; margin-bottom:5px; }
      .fb-bars { display:flex; flex-direction:column; gap:4px; }
      .fb-bar-wrap { display:flex; align-items:center; gap:8px; }
      .fb-bar-label { font-size:10px; color:#aaa; width:36px; flex-shrink:0; }
      .fb-bar-bg { flex:1; background:#f0f0f4; border-radius:4px; height:8px; overflow:hidden; }
      .fb-bar-fill { height:100%; border-radius:4px; transition:width 0.4s; }
      .fb-bar-val { font-size:11px; font-weight:700; color:#555; width:24px; text-align:right; }
      .fb-quote { font-size:12px; color:#555; font-style:italic; background:#f8f8fa; border-left:3px solid #ff00bf; padding:8px 12px; border-radius:0 8px 8px 0; margin-top:6px; line-height:1.5; }
      .fb-quote-from { color:#aaa; font-style:normal; font-size:11px; }
    </style>
    ${bars}
    ${quotes ? `<div class="fb-section-label" style="font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:0.4px;color:#999;margin:12px 0 6px">Written Feedback</div>${quotes}` : ''}
  </div>`;
}

// Full standalone HTML page for "show my feedback"
function formatFeedbackHTML(receiverName, fb) {
  if (!fb) return null;

  const overallColor = ratingColor((fb.overallFreq + fb.overallImpact) / 2);
  const overallLabel = (fb.overallFreq + fb.overallImpact) / 2 >= 3.5 ? 'Strong' :
                       (fb.overallFreq + fb.overallImpact) / 2 >= 2.5 ? 'Solid' : 'Developing';

  const valueCards = fb.scores.map(s => {
    const fPct = s.avgFreq   !== null ? Math.round((s.avgFreq   / 4) * 100) : 0;
    const iPct = s.avgImpact !== null ? Math.round((s.avgImpact / 4) * 100) : 0;
    const fLabel = s.avgFreq !== null ? FREQ_LABELS[Math.round(s.avgFreq)] : 'No data';
    const delta = s.avgFreq !== null && s.avgImpact !== null ? s.avgImpact - s.avgFreq : null;
    const deltaNote = delta !== null && Math.abs(delta) >= 0.5
      ? (delta < 0 ? `⚠️ Impact trails frequency — behavior is frequent but not landing as strongly` : `✨ Impact exceeds frequency — high leverage when you do it`)
      : '';
    return `
    <div class="val-card">
      <div class="val-header">
        <span class="val-emoji">${s.emoji}</span>
        <span class="val-name">${s.label}</span>
        ${s.avgFreq !== null ? `<span class="val-badge" style="background:${ratingColor(s.avgFreq)}20;color:${ratingColor(s.avgFreq)}">${fLabel}</span>` : ''}
      </div>
      <div class="bar-row">
        <span class="bar-lbl">Frequency</span>
        <div class="bar-bg"><div class="bar-fill" style="width:${fPct}%;background:${ratingColor(s.avgFreq)}"></div></div>
        <span class="bar-num">${s.avgFreq !== null ? s.avgFreq.toFixed(1) : '—'}<span class="bar-max">/4</span></span>
      </div>
      <div class="bar-row">
        <span class="bar-lbl">Impact</span>
        <div class="bar-bg"><div class="bar-fill" style="width:${iPct}%;background:${ratingColor(s.avgImpact)}"></div></div>
        <span class="bar-num">${s.avgImpact !== null ? s.avgImpact.toFixed(1) : '—'}<span class="bar-max">/4</span></span>
      </div>
      ${deltaNote ? `<div class="delta-note">${deltaNote}</div>` : ''}
    </div>`;
  }).join('');

  const quotes = fb.openTexts.map(q => `
    <div class="quote-card">
      <div class="quote-text">"${q.text}"</div>
      <div class="quote-meta">${q.giver} · ${q.date ?? ''}</div>
    </div>`).join('');

  return `<!DOCTYPE html><html><head><meta charset="utf-8"><style>
    * { box-sizing:border-box; margin:0; padding:0; }
    body { font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif; background:#f8f8fa; padding:24px; font-size:14px; color:#1a1a1a; }
    .header { background:#fff; border-radius:14px; padding:20px 24px; margin-bottom:16px; box-shadow:0 1px 4px rgba(0,0,0,0.07); display:flex; align-items:center; gap:16px; }
    .header-avatar { width:52px; height:52px; border-radius:50%; background:#ff00bf; color:#fff; font-size:20px; font-weight:800; display:flex; align-items:center; justify-content:center; flex-shrink:0; }
    .header-name { font-size:18px; font-weight:800; }
    .header-sub { font-size:13px; color:#666; margin-top:2px; }
    .overall-badge { margin-left:auto; background:${overallColor}20; color:${overallColor}; font-size:13px; font-weight:700; padding:6px 14px; border-radius:20px; }
    .section-title { font-size:11px; font-weight:700; text-transform:uppercase; letter-spacing:0.5px; color:#999; margin:20px 0 10px; }
    .val-card { background:#fff; border-radius:12px; padding:16px 20px; margin-bottom:12px; box-shadow:0 1px 4px rgba(0,0,0,0.07); }
    .val-header { display:flex; align-items:center; gap:10px; margin-bottom:12px; }
    .val-emoji { font-size:18px; }
    .val-name { font-size:15px; font-weight:700; flex:1; }
    .val-badge { font-size:11px; font-weight:600; padding:3px 10px; border-radius:20px; }
    .bar-row { display:flex; align-items:center; gap:10px; margin-bottom:6px; }
    .bar-lbl { font-size:11px; color:#aaa; width:70px; flex-shrink:0; }
    .bar-bg { flex:1; background:#f0f0f4; border-radius:6px; height:10px; overflow:hidden; }
    .bar-fill { height:100%; border-radius:6px; transition:width 0.4s; }
    .bar-num { font-size:13px; font-weight:700; color:#333; width:36px; text-align:right; }
    .bar-max { font-size:10px; color:#aaa; font-weight:400; }
    .delta-note { margin-top:8px; font-size:12px; color:#666; padding:6px 10px; background:#f8f8fa; border-radius:8px; }
    .quote-card { background:#fff; border-radius:12px; padding:16px 20px; margin-bottom:10px; box-shadow:0 1px 4px rgba(0,0,0,0.07); border-left:3px solid #ff00bf; }
    .quote-text { font-size:13px; color:#333; line-height:1.6; font-style:italic; margin-bottom:8px; }
    .quote-meta { font-size:11px; color:#aaa; }
  </style></head><body>
    <div class="header">
      <div class="header-avatar">${receiverName.split(' ').map(w => w[0]).join('').slice(0,2)}</div>
      <div>
        <div class="header-name">${receiverName}</div>
        <div class="header-sub">${fb.count} response${fb.count !== 1 ? 's' : ''} · From: ${fb.givers.join(', ')}</div>
      </div>
      <div class="overall-badge">${overallLabel}</div>
    </div>
    <div class="section-title">Values Ratings</div>
    ${valueCards}
    ${fb.openTexts.length ? `<div class="section-title">Written Feedback</div>${quotes}` : ''}
  </body></html>`;
}

// ── Peer Feedback tool ────────────────────────────────────────────────────────
server.tool(
  'get_perf_feedback',
  'Show peer feedback and values ratings received from coworkers. Use for: show my feedback, what feedback have I received, how am I rated on values, peer feedback, performance feedback, how do my peers rate me, show my values scores.',
  {},
  async () => {
    try {
      const [profileR, entries] = await Promise.all([
        wd('/workers/me'),
        fetchFeedbackEntries(),
      ]);
      if (!entries) return { content: [{ type: 'text', text: 'Could not fetch feedback data.' }] };

      const myName = profileR.data?.descriptor;
      if (!myName) return { content: [{ type: 'text', text: 'Could not resolve your name from Workday.' }] };

      const fb = aggregateFeedback(entries, myName);
      if (!fb) return { content: [{ type: 'text', text: `No submitted feedback found for ${myName} yet.` }] };

      const html = formatFeedbackHTML(myName, fb);
      const followUp = `\n\n💡 **You can:**\n- "Show my career pathway" — see how feedback maps to your level expectations\n- "What feedback have I given?" — see feedback you've submitted\n- "Show full IC ladder" — compare your scores to level expectations`;
      return {
        content: [
          htmlOrText(html, fb.scores.map(s => s.label + ': Freq ' + (s.avgFreq?.toFixed(1) ?? 'NA') + ' Impact ' + (s.avgImpact?.toFixed(1) ?? 'NA')).join('\n')),
          { type: 'text', text: followUp },
        ]
      };
    } catch (e) {
      return { content: [{ type: 'text', text: `Error: ${e.response?.data ?? e.message}` }] };
    }
  }
);

// ── Gen UI toggle ─────────────────────────────────────────────────────────────
server.tool(
  'set_gen_ui',
  'Enable or disable rich HTML visual cards (Gen UI). Use "turn off gen UI", "disable visual cards", "plain text mode", "turn on gen UI", "enable visual mode".',
  { enabled: z.boolean().describe('true = rich HTML cards on, false = plain text responses') },
  async ({ enabled }) => {
    genUIEnabled = enabled;
    return { content: [{ type: 'text', text: `Gen UI is now ${enabled ? '✅ ON — rich HTML cards will render' : '⚡ OFF — plain text responses only'}` }] };
  }
);

// ─── Start ────────────────────────────────────────────────────────────────────

const transport = new StdioServerTransport();
await server.connect(transport);
