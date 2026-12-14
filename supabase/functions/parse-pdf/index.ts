import "@supabase/functions-js/edge-runtime.d.ts"
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { AwsClient } from 'https://esm.sh/aws4fetch@1.0.20';

const ANTHROPIC_KEY = Deno.env.get('ANTHROPIC_KEY')!;
const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SUPABASE_SERVICE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const SUPABASE_ANON_KEY = Deno.env.get('SUPABASE_ANON_KEY')!;
const RESEND_API_KEY = Deno.env.get('RESEND_API_KEY');
const R2_ENDPOINT = 'https://20a98cdbaaa18ad93be74da2a7a145aa.r2.cloudflarestorage.com';
const R2_BUCKET = 'lifex-app';

const aws = new AwsClient({
  accessKeyId: Deno.env.get('R2_ACCESS_KEY_ID')!,
  secretAccessKey: Deno.env.get('R2_SECRET_ACCESS_KEY')!,
  service: 's3',
  region: 'auto',
});

function cors(body: string, status = 200) {
  return new Response(body, {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': 'https://lifex.xgym.com.au',
      'Access-Control-Allow-Headers': 'authorization, content-type, apikey, x-user-jwt',
    },
  });
}

// Strip comparison operators and convert to number (handles "<0.1", ">200", etc.)
function toNum(v: any): number | null {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'number') return v;
  const cleaned = String(v).replace(/[<>≤≥\s]/g, '');
  const n = parseFloat(cleaned);
  return isNaN(n) ? null : n;
}

// ── Patient name safety check ────────────────────────────────────────
// Stops a scan being saved/emailed to the wrong client. Compares the name
// printed on the PDF with the client's profile name.
function nameTokens(s: string): string[] {
  return (s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/[^a-z]+/g, ' ').trim().split(' ').filter(Boolean);
}
function editDistance(a: string, b: string): number {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++)
    d[i][j] = Math.min(d[i-1][j] + 1, d[i][j-1] + 1, d[i-1][j-1] + (a[i-1] === b[j-1] ? 0 : 1));
  return d[a.length][b.length];
}
// Same word, or a one-letter typo on longer names (Gary / Garry)
function sameWord(a: string, b: string): boolean {
  return a === b || (a.length >= 4 && b.length >= 4 && editDistance(a, b) <= 1);
}
// First names also allow nicknames/initials (Dan / Daniel, "D")
function firstNameMatches(first: string, pdf: string[]): boolean {
  return pdf.some(q => sameWord(q, first) || (q.length === 1 && q === first[0])
    || (q.length >= 3 && first.startsWith(q)) || (first.length >= 3 && q.startsWith(first)));
}
function namesMatch(profileName: string, pdfName: string): boolean {
  const p = nameTokens(profileName), q = nameTokens(pdfName);
  if (!p.length || !q.length) return false;
  const first = p[0], rest = p.slice(1);
  // Surname: any non-first profile word appears on the PDF (handles double-barrelled names)
  const surnameOk = rest.length === 0 || rest.some(r => q.some(x => sameWord(x, r)));
  return surnameOk && firstNameMatches(first, q);
}

// The service role can't SELECT public.profiles here (permission denied since the
// April RLS migration), so fall back through sources that do work.
async function lookupClientName(sb: any, clientId: string, staffAuth: string | null): Promise<string> {
  try {
    const { data } = await sb.from('profiles').select('full_name').eq('id', clientId).maybeSingle();
    if (data?.full_name?.trim()) return data.full_name.trim();
  } catch { /* fall through */ }
  try {
    const { data } = await sb.auth.admin.getUserById(clientId);
    const n = data?.user?.user_metadata?.full_name;
    if (typeof n === 'string' && n.trim()) return n.trim();
  } catch { /* fall through */ }
  try {
    // Read as the uploading staff member — RLS lets staff read all profiles (covers ghost/imported clients)
    if (staffAuth) {
      const asStaff = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
        auth: { autoRefreshToken: false, persistSession: false },
        global: { headers: { Authorization: staffAuth } },
      });
      const { data } = await asStaff.from('profiles').select('full_name').eq('id', clientId).maybeSingle();
      if (data?.full_name?.trim()) return data.full_name.trim();
    }
  } catch { /* fall through */ }
  return '';
}

function toInt(v: any): number | null {
  const n = toNum(v);
  return n !== null ? Math.round(n) : null;
}

async function sendResultsEmail(sb: any, clientId: string, scanType: string, parsed: any, firstNameHint?: string, pdfBase64?: string) {
  if (!RESEND_API_KEY) return;

  const { data: { user }, error: userErr } = await sb.auth.admin.getUserById(clientId);
  if (userErr || !user?.email) return;

  const { data: profile } = await sb.from('profiles').select('full_name').eq('id', clientId).single();
  const firstName = profile?.full_name?.split(' ')[0] || firstNameHint || 'there';

  let subject = '';
  let bodyLines: string[] = [];

  if (scanType === 'DEXA') {
    subject = 'Your DEXA Scan Results — XGYM Castle Hill';

    // Pull previous scan to show change if available
    const { data: prev } = await sb
      .from('dexa_scans')
      .select('fat_pct, lean_g, vat_area_cm2')
      .eq('client_id', clientId)
      .lt('scan_date', parsed.scan_date)
      .order('scan_date', { ascending: false })
      .limit(1)
      .maybeSingle();

    // Body fat line
    if (parsed.fat_pct != null) {
      const fat = Number(parsed.fat_pct).toFixed(1);
      let fatNote = '';
      if (prev?.fat_pct != null) {
        const diff = Number(parsed.fat_pct) - Number(prev.fat_pct);
        if (Math.abs(diff) >= 0.1) fatNote = diff < 0 ? ` (down ${Math.abs(diff).toFixed(1)}% from last time)` : ` (up ${diff.toFixed(1)}% from last time)`;
      }
      bodyLines.push(`• Body fat: <strong>${fat}%</strong>${fatNote}`);
    }

    // Lean mass line
    if (parsed.lean_g != null) {
      const leanKg = (parsed.lean_g / 1000).toFixed(1);
      let leanNote = '';
      if (prev?.lean_g != null) {
        const diffG = parsed.lean_g - prev.lean_g;
        if (Math.abs(diffG) >= 100) leanNote = diffG > 0 ? ` (up ${(diffG/1000).toFixed(1)} kg)` : ` (down ${(Math.abs(diffG)/1000).toFixed(1)} kg)`;
      }
      bodyLines.push(`• Lean mass: <strong>${leanKg} kg</strong>${leanNote}`);
    }

    // VAT line with plain-English status
    if (parsed.vat_area_cm2 != null) {
      const vat = Number(parsed.vat_area_cm2);
      const vatStatus = vat < 100 ? 'in the healthy range' : vat <= 160 ? 'borderline — worth keeping an eye on' : 'elevated — something to work on';
      bodyLines.push(`• VAT area: <strong>${vat} cm²</strong> — ${vatStatus}`);
    }

  } else if (scanType === 'RMR') {
    subject = 'Your RMR Results — XGYM Castle Hill';

    if (parsed.kcal != null) {
      bodyLines.push(`• Resting metabolic rate: <strong>${parsed.kcal} kcal/day</strong>`);
    }
    if (parsed.fat_pct != null) {
      const fatBurn = Number(parsed.fat_pct).toFixed(0);
      const fatNote = Number(parsed.fat_pct) >= 80 ? ' — excellent fat burning' : Number(parsed.fat_pct) >= 65 ? ' — good, aim for 80%+' : ' — room to improve';
      bodyLines.push(`• Fat burning: <strong>${fatBurn}%</strong>${fatNote}`);
    }
    if (parsed.glucose_pct != null) {
      bodyLines.push(`• Glucose reliance: <strong>${Number(parsed.glucose_pct).toFixed(0)}%</strong>`);
    }

  } else if (scanType === 'BLOOD') {
    subject = 'Your Blood Panel Results — XGYM Castle Hill';
    const markers = parsed.markers || [];
    const outOfRange = markers.filter((m: any) => m.status === 'high' || m.status === 'low');
    if (outOfRange.length === 0) {
      bodyLines.push(`All ${markers.length} markers came back within range — good result.`);
    } else {
      const names = outOfRange.slice(0, 3).map((m: any) => m.name).join(', ');
      bodyLines.push(`${markers.length} markers tested — ${outOfRange.length} flagged (${names}${outOfRange.length > 3 ? ' and more' : ''}). Full detail is in the app.`);
    }

  } else if (scanType === 'HORMONES') {
    subject = 'Your Hormone Panel Results — XGYM Castle Hill';
    const markers = parsed.markers || [];
    const outOfRange = markers.filter((m: any) => m.status === 'high' || m.status === 'low');
    if (outOfRange.length === 0) {
      bodyLines.push(`All ${markers.length} markers came back within range.`);
    } else {
      const names = outOfRange.slice(0, 3).map((m: any) => m.name).join(', ');
      bodyLines.push(`${markers.length} markers tested — ${outOfRange.length} flagged (${names}${outOfRange.length > 3 ? ' and more' : ''}). Full detail is in the app.`);
    }
  }

  if (!subject) return;

  const resultsList = bodyLines.map(l => `<p style="margin:4px 0;font-size:15px;color:#222">${l}</p>`).join('\n');

  const introLine = scanType === 'DEXA'
    ? `Your DEXA report has been uploaded to your Life X profile. You can also download the <a href="https://lifex.xgym.com.au/interpretation-guide.html" style="color:#b8860b;font-weight:600">DEXA Interpretation Guide</a> for help understanding your results.`
    : scanType === 'RMR'
    ? `Your RMR (Resting Metabolic Rate) results have been uploaded to your Life X profile. These show how your body burns fuel at rest — a great starting point for dialling in your nutrition.`
    : scanType === 'BLOOD'
    ? `Your blood panel results have been uploaded to your Life X profile. Full marker detail, ranges, and context are all in the app.`
    : `Your hormone panel results have been uploaded to your Life X profile. Full marker detail and ranges are in the app.`;

  const html = `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#f0f0f0;font-family:Arial,Helvetica,sans-serif">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#f0f0f0">
    <tr><td align="center" style="padding:40px 16px">
      <table cellpadding="0" cellspacing="0" style="max-width:520px;width:100%;background:#08090b;border-radius:16px;overflow:hidden">

        <!-- Header -->
        <tr><td style="padding:32px 40px 24px;text-align:center;border-bottom:1px solid rgba(255,255,255,0.07)">
          <div style="display:inline-block;width:52px;height:52px;background:#f5c842;border-radius:12px;line-height:52px;font-family:Georgia,serif;font-size:24px;font-weight:900;color:#000;text-align:center">LX</div>
          <div style="margin-top:10px;font-size:20px;font-weight:700;letter-spacing:4px;color:#ffffff;text-transform:uppercase">Life X</div>
          <div style="font-size:11px;color:#5a6272;letter-spacing:2px;text-transform:uppercase;margin-top:2px">Body Intelligence</div>
        </td></tr>

        <!-- Body -->
        <tr><td style="padding:32px 40px 24px">
          <p style="margin:0 0 16px;font-size:16px;color:#eef0f3;line-height:1.6">Hi ${firstName},</p>
          <p style="margin:0 0 20px;font-size:15px;color:#c0c8d4;line-height:1.7">${introLine}</p>
          <p style="margin:0 0 14px;font-size:13px;font-weight:600;text-transform:uppercase;letter-spacing:1px;color:#5a6272">Your Key Numbers</p>
          <div style="background:#0f1114;border-left:3px solid #f5c842;padding:14px 18px;margin-bottom:28px;border-radius:0 8px 8px 0">
            ${bodyLines.map(l => `<p style="margin:5px 0;font-size:14px;color:#c0c8d4;line-height:1.6">${l}</p>`).join('\n')}
          </div>
          <p style="margin:0 0 24px;font-size:15px;color:#c0c8d4;line-height:1.7">View your full results — bone density, regional breakdown, and comparisons with previous scans — in the Life X app.</p>

          <!-- CTA Button -->
          <table cellpadding="0" cellspacing="0" width="100%" style="margin-bottom:28px">
            <tr><td align="center">
              <a href="https://lifex.xgym.com.au/dashboard.html" style="display:inline-block;padding:15px 36px;background:#f5c842;color:#000000;font-size:15px;font-weight:700;text-decoration:none;border-radius:8px;letter-spacing:1px;text-transform:uppercase">
                View My Results &rarr;
              </a>
            </td></tr>
          </table>

          <p style="margin:0 0 16px;font-size:14px;color:#8a94a6;line-height:1.7">Happy with your appointment? A quick Google review goes a long way — it only takes a minute.</p>

          <!-- Google Review Button -->
          <table cellpadding="0" cellspacing="0" width="100%" style="margin-bottom:28px">
            <tr><td align="center">
              <a href="https://g.page/r/CaGLAWIoh-6oEBM/review" style="display:inline-block;padding:12px 28px;background:transparent;border:1px solid rgba(245,200,66,0.35);color:#f5c842;font-size:13px;font-weight:600;text-decoration:none;border-radius:8px;letter-spacing:0.5px;">
                Leave a Google Review ★
              </a>
            </td></tr>
          </table>

          <p style="margin:0;font-size:14px;color:#5a6272;line-height:1.7">Any questions? Just reply to this email.</p>
        </td></tr>

        <!-- Footer -->
        <tr><td style="padding:20px 40px 28px;border-top:1px solid rgba(255,255,255,0.07)">
          <p style="margin:0 0 3px;font-size:13px;color:#5a6272;font-weight:600">The Life X Team</p>
          <p style="margin:0 0 3px;font-size:13px;color:#5a6272">DEXA Scan Technician — XGYM Castle Hill</p>
          <p style="margin:0 0 3px;font-size:13px;color:#5a6272">0424 023 601 · 5/9 Salisbury Rd, Castle Hill NSW 2154</p>
          <p style="margin:0;font-size:13px;color:#5a6272"><a href="https://xgym.com.au/dexa-scan" style="color:#5a6272;text-decoration:none">xgym.com.au/dexa-scan</a></p>
        </td></tr>

      </table>
    </td></tr>
  </table>
</body>
</html>`;

  try {
    await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${RESEND_API_KEY}`,
      },
      body: JSON.stringify({
        from: 'DEXA XGYM Castle Hill <dexa@xgym.com.au>',
        to: [user.email],
        bcc: ['dexa@xgym.com.au'],
        reply_to: 'dexa@xgym.com.au',
        subject,
        html,
        ...(pdfBase64 ? { attachments: [{ filename: `${scanType}-scan-results.pdf`, content: pdfBase64 }] } : {}),
      }),
    });
  } catch {
    // non-fatal
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_PDF_BYTES = 20 * 1024 * 1024; // 20 MB base64 limit

function decodeJwt(token: string): any {
  try { return JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))); } catch { return null; }
}
function verifyStaff(req: Request): boolean {
  const h = req.headers.get('Authorization');
  return !!(h?.startsWith('Bearer ') && decodeJwt(h.slice(7))?.app_metadata?.is_staff);
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: { 'Access-Control-Allow-Origin': 'https://lifex.xgym.com.au', 'Access-Control-Allow-Headers': 'authorization, content-type, apikey, x-user-jwt' } });

  try {
    if (!verifyStaff(req)) {
      return cors(JSON.stringify({ error: 'Unauthorized' }), 401);
    }

    const { pdfBase64, clientId, firstName: firstNameHint, parseOnly, confirmClientName } = await req.json();

    if (!pdfBase64) {
      return cors(JSON.stringify({ error: 'Missing pdfBase64' }), 400);
    }
    if (!parseOnly && !clientId) {
      return cors(JSON.stringify({ error: 'Missing clientId' }), 400);
    }
    if (clientId && !UUID_RE.test(clientId)) {
      return cors(JSON.stringify({ error: 'Invalid clientId' }), 400);
    }
    if (pdfBase64.length > MAX_PDF_BYTES) {
      return cors(JSON.stringify({ error: 'PDF too large (max 15 MB)' }), 400);
    }

    // Send PDF to Claude for parsing
    const claudeRes = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': ANTHROPIC_KEY,
        'anthropic-version': '2023-06-01',
        'anthropic-beta': 'pdfs-2024-09-25',
      },
      body: JSON.stringify({
        model: 'claude-haiku-4-5-20251001',
        max_tokens: 4096,
        messages: [{
          role: 'user',
          content: [
            {
              type: 'document',
              source: {
                type: 'base64',
                media_type: 'application/pdf',
                data: pdfBase64,
              },
            },
            {
              type: 'text',
              text: `Analyse this health scan PDF and extract the data.

First, identify the scan type: DEXA, BLOOD, HORMONES, or RMR.

Then extract all relevant data and return ONLY a valid JSON object with this structure:

For DEXA:
{"type":"DEXA","scan_date":"YYYY-MM-DD","scan_number":1,"patient_name":"","dob":"YYYY-MM-DD","patient_age":0,"sex":"male","height_cm":0.0,"weight_kg":0.0,"fat_pct":0.0,"fat_g":0,"lean_g":0,"total_g":0,"bmd":0.0,"t_score":0.0,"z_score":0.0,"pr_pct":0.0,"vat_g":0,"vat_area_cm2":0.0,"android_fat_pct":0.0,"android_fat_g":0,"android_lean_g":0,"gynoid_fat_pct":0.0,"gynoid_fat_g":0,"gynoid_lean_g":0,"ag_ratio":0.0,"trunk_fat_pct":0.0,"trunk_fat_g":0,"trunk_lean_g":0,"ffmi":0.0,"almi":0.0,"fmi":0.0,"spine_bmd":0.0,"femur_neck_bmd":0.0,"left_arm_fat_pct":0.0,"right_arm_fat_pct":0.0,"left_leg_fat_pct":0.0,"right_leg_fat_pct":0.0,"left_arm_lean_g":0,"right_arm_lean_g":0,"left_leg_lean_g":0,"right_leg_lean_g":0,"left_arm_fat_g":0,"right_arm_fat_g":0,"left_leg_fat_g":0,"right_leg_fat_g":0}

Extract from the patient info header: patient_name (full name as written on the scan), patient_age (integer years), sex ("male" or "female"), height_cm (numeric), weight_kg (numeric), dob (date of birth as YYYY-MM-DD).
Extract from Adipose Indices: fmi = "Fat Mass/Height²", vat_area_cm2 = "Est. VAT Area (cm²)".
Extract from Lean Indices: ffmi = "Lean/Height²", almi = "Appen. Lean/Height²".
Extract from Body Composition Results table — for each row extract % Fat, Lean (g), Fat (g):
  - "L Arm" row → left_arm_fat_pct, left_arm_lean_g, left_arm_fat_g
  - "R Arm" row → right_arm_fat_pct, right_arm_lean_g, right_arm_fat_g
  - "Trunk" row → trunk_fat_pct, trunk_lean_g, trunk_fat_g
  - "L Leg" row → left_leg_fat_pct, left_leg_lean_g, left_leg_fat_g
  - "R Leg" row → right_leg_fat_pct, right_leg_lean_g, right_leg_fat_g
Extract from the Android/Gynoid region table:
  - Android row → android_fat_pct (% Fat), android_fat_g (Fat g), android_lean_g (Lean g)
  - Gynoid row → gynoid_fat_pct (% Fat), gynoid_fat_g (Fat g), gynoid_lean_g (Lean g)
Extract bone mineral density values:
  - spine_bmd: Lumbar Spine or L1-L4 BMD (g/cm²) — look for "Spine" or "L1-L4" row
  - femur_neck_bmd: Femur Neck or Left Femur Neck BMD (g/cm²)
  - bmd: Total Body BMD from the total body DXA results

For RMR:
{"type":"RMR","patient_name":"","test_date":"YYYY-MM-DD","kcal":0,"kj":0,"fat_pct":0.0,"glucose_pct":0.0,"feo2":0.0,"pop_min":0,"pop_max":0}

For BLOOD:
{"type":"BLOOD","patient_name":"","panel_date":"YYYY-MM-DD","lab_name":"","markers":[{"category":"","name":"","value":0.0,"unit":"","ref_min":0.0,"ref_max":0.0,"display_min":0.0,"display_max":0.0,"status":"normal"}]}

For HORMONES:
{"type":"HORMONES","patient_name":"","panel_date":"YYYY-MM-DD","markers":[{"name":"","value":0.0,"unit":"","ref_min":0.0,"ref_max":0.0,"display_min":0.0,"display_max":0.0,"status":"normal","note":""}]}

Status must be one of: normal, high, low, optimal.

For every scan type, set patient_name to the patient's full name exactly as printed on the report (e.g. "Smith, John" or "John Smith"). If no patient name appears anywhere on the document, use "".

If the document is NOT a health scan (e.g. a referral letter, consent form, invoice, or bone density-only report without body composition data), return exactly: {"type":"UNKNOWN"}

Return ONLY the JSON, no other text.`,
            },
          ],
        }],
      }),
    });

    const claudeData = await claudeRes.json();
    if (claudeData.type === 'error') {
      return cors(JSON.stringify({ error: `Claude API error: ${claudeData.error?.message || JSON.stringify(claudeData.error)}` }), 500);
    }
    const rawText = claudeData.content?.[0]?.text || '';

    let parsed: any;
    try {
      // Strip markdown code fences if present
      const clean = rawText.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/,'').trim();
      parsed = JSON.parse(clean);
    } catch {
      const match = rawText.match(/\{[\s\S]*\}/);
      if (!match) return cors(JSON.stringify({ error: 'Could not parse Claude response', raw: rawText.slice(0, 500) }), 500);
      try {
        parsed = JSON.parse(match[0]);
      } catch (e2) {
        return cors(JSON.stringify({ error: `JSON parse failed: ${String(e2)}`, raw: rawText.slice(0, 500) }), 500);
      }
    }

    // If dry run, return parsed data without saving or emailing
    if (parseOnly) {
      return cors(JSON.stringify({ parseOnly: true, type: parsed.type, patient_name: parsed.patient_name || null }));
    }

    // Save to Supabase using service role (bypasses RLS)
    const sb = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY, {
      auth: { autoRefreshToken: false, persistSession: false }
    });
    const scanType = parsed.type;

    // Name safety check — runs BEFORE anything is stored or emailed.
    // The only override is staff typing the client's full profile name exactly
    // (confirmClientName), verified here so the browser can't skip it.
    if (scanType && scanType !== 'UNKNOWN') {
      const profileName = await lookupClientName(sb, clientId, req.headers.get('Authorization'));
      const pdfName = String(parsed.patient_name || '').trim();
      const autoMatch = !!pdfName && !!profileName && namesMatch(profileName, pdfName);
      const typedOk = !!profileName && typeof confirmClientName === 'string'
        && nameTokens(confirmClientName).join(' ') === nameTokens(profileName).join(' ');
      if (!autoMatch && typedOk) {
        console.warn(`Name check OVERRIDDEN by typed confirmation: client="${profileName}" pdf="${pdfName}" type=${scanType}`);
      }
      if (!autoMatch && !typedOk) {
        console.warn(`Name check blocked upload: client="${profileName}" pdf="${pdfName}" type=${scanType} typed=${confirmClientName ? 'wrong' : 'none'}`);
        return cors(JSON.stringify({
          // `error` makes older portal builds show a clear failure instead of "saved"
          error: !profileName
            ? `Couldn't look up this client's name to check the PDF — nothing was saved or emailed. Tell Daniel.`
            : !pdfName
            ? `No patient name found on this ${scanType} PDF — nothing was saved or emailed. Check it's the right person.`
            : `Name on PDF ("${pdfName}") doesn't match this client ("${profileName}") — nothing was saved or emailed.`,
          nameMismatch: true,
          typedNameWrong: !!confirmClientName,
          reason: !profileName ? 'client_name_lookup_failed' : !pdfName ? 'no_name_on_pdf' : 'different_name',
          pdfName: pdfName || null,
          profileName: profileName || null,
          type: scanType,
        }));
      }
    }

    // Upload original PDF to storage
    const scanDate = parsed.scan_date || parsed.panel_date || parsed.test_date || new Date().toISOString().slice(0, 10);
    const pdfPath = `${clientId}/${scanDate}-${scanType.toLowerCase()}.pdf`;
    const pdfBytes = Uint8Array.from(atob(pdfBase64), c => c.charCodeAt(0));
    // PDFs go to R2; Supabase Storage is only a fallback if R2 is unreachable
    let r2Ok = false;
    try {
      const r2Res = await aws.fetch(`${R2_ENDPOINT}/${R2_BUCKET}/${pdfPath}`, {
        method: 'PUT',
        body: pdfBytes,
        headers: { 'Content-Type': 'application/pdf' },
      });
      r2Ok = r2Res.ok;
      if (!r2Ok) console.error('R2 upload failed:', r2Res.status, await r2Res.text());
    } catch (e) {
      console.error('R2 upload error:', e);
    }
    if (!r2Ok) {
      await sb.storage.from('scans').upload(pdfPath, pdfBytes, {
        contentType: 'application/pdf',
        upsert: true,
      });
    }
    // (storage errors are non-fatal — data still saves)

    if (scanType === 'DEXA') {
      const { error } = await sb.from('dexa_scans').upsert({
        client_id: clientId,
        scan_date: parsed.scan_date,
        scan_number: toInt(parsed.scan_number),
        patient_name: parsed.patient_name || null,
        dob: parsed.dob || null,
        patient_age: toInt(parsed.patient_age),
        sex: parsed.sex || null,
        height_cm: toNum(parsed.height_cm),
        weight_kg: toNum(parsed.weight_kg),
        fat_pct: toNum(parsed.fat_pct),
        fat_g: toInt(parsed.fat_g),
        lean_g: toInt(parsed.lean_g),
        total_g: toInt(parsed.total_g),
        bmd: parsed.bmd,
        t_score: parsed.t_score,
        z_score: parsed.z_score,
        pr_pct: parsed.pr_pct,
        vat_g: toInt(parsed.vat_g),
        vat_area_cm2: toNum(parsed.vat_area_cm2),
        trunk_fat_pct: toNum(parsed.trunk_fat_pct),
        trunk_lean_g: toInt(parsed.trunk_lean_g),
        trunk_fat_g: toInt(parsed.trunk_fat_g),
        android_fat_pct: toNum(parsed.android_fat_pct),
        android_fat_g: toInt(parsed.android_fat_g),
        android_lean_g: toInt(parsed.android_lean_g),
        gynoid_fat_pct: toNum(parsed.gynoid_fat_pct),
        gynoid_fat_g: toInt(parsed.gynoid_fat_g),
        gynoid_lean_g: toInt(parsed.gynoid_lean_g),
        ag_ratio: parsed.ag_ratio,
        spine_bmd: toNum(parsed.spine_bmd),
        femur_neck_bmd: toNum(parsed.femur_neck_bmd),
        ffmi: toNum(parsed.ffmi),
        almi: toNum(parsed.almi),
        fmi: toNum(parsed.fmi),
        left_arm_fat_pct: toNum(parsed.left_arm_fat_pct),
        right_arm_fat_pct: toNum(parsed.right_arm_fat_pct),
        left_leg_fat_pct: toNum(parsed.left_leg_fat_pct),
        right_leg_fat_pct: toNum(parsed.right_leg_fat_pct),
        left_arm_lean_g: toInt(parsed.left_arm_lean_g),
        right_arm_lean_g: toInt(parsed.right_arm_lean_g),
        left_leg_lean_g: toInt(parsed.left_leg_lean_g),
        right_leg_lean_g: toInt(parsed.right_leg_lean_g),
        left_arm_fat_g: toInt(parsed.left_arm_fat_g),
        right_arm_fat_g: toInt(parsed.right_arm_fat_g),
        left_leg_fat_g: toInt(parsed.left_leg_fat_g),
        right_leg_fat_g: toInt(parsed.right_leg_fat_g),
        pdf_path: pdfPath,
      }, { onConflict: 'client_id,scan_date' });
      if (error) return cors(JSON.stringify({ error: error.message }), 500);
      sendResultsEmail(sb, clientId, 'DEXA', parsed, firstNameHint, pdfBase64);

    } else if (scanType === 'RMR') {
      const { error } = await sb.from('rmr_tests').insert({
        client_id: clientId,
        test_date: parsed.test_date,
        kcal: toInt(parsed.kcal),
        kj: toInt(parsed.kj),
        fat_pct: parsed.fat_pct,
        glucose_pct: parsed.glucose_pct,
        feo2: parsed.feo2,
        pop_min: toInt(parsed.pop_min),
        pop_max: toInt(parsed.pop_max),
        pdf_path: pdfPath,
      });
      if (error) return cors(JSON.stringify({ error: error.message }), 500);
      sendResultsEmail(sb, clientId, 'RMR', parsed, firstNameHint, pdfBase64);

    } else if (scanType === 'BLOOD') {
      const { data: panel, error: panelErr } = await sb.from('blood_panels').insert({
        client_id: clientId,
        panel_date: parsed.panel_date,
        lab_name: parsed.lab_name || '',
        pdf_path: pdfPath,
      }).select().single();
      if (panelErr) return cors(JSON.stringify({ error: panelErr.message }), 500);

      const markers = parsed.markers.map((m: any) => ({
        panel_id: panel.id,
        category: m.category || 'Other',
        name: m.name,
        value: toNum(m.value) ?? 0,
        unit: m.unit || '',
        display_min: toNum(m.display_min) ?? 0,
        display_max: toNum(m.display_max) ?? 100,
        ref_min: toNum(m.ref_min) ?? 0,
        ref_max: toNum(m.ref_max) ?? 0,
        status: m.status || 'normal',
      }));
      const { error: markersErr } = await sb.from('blood_markers').insert(markers);
      if (markersErr) return cors(JSON.stringify({ error: markersErr.message }), 500);
      sendResultsEmail(sb, clientId, 'BLOOD', parsed, firstNameHint, pdfBase64);

    } else if (scanType === 'HORMONES') {
      const { data: panel, error: panelErr } = await sb.from('hormone_panels').insert({
        client_id: clientId,
        panel_date: parsed.panel_date,
        pdf_path: pdfPath,
      }).select().single();
      if (panelErr) return cors(JSON.stringify({ error: panelErr.message }), 500);

      const markers = parsed.markers.map((m: any) => ({
        panel_id: panel.id,
        name: m.name,
        value: toNum(m.value) ?? 0,
        unit: m.unit || '',
        display_min: toNum(m.display_min) ?? 0,
        display_max: toNum(m.display_max) ?? 100,
        ref_min: toNum(m.ref_min) ?? 0,
        ref_max: toNum(m.ref_max) ?? 0,
        status: m.status || 'normal',
        note: m.note || '',
      }));
      const { error: markersErr } = await sb.from('hormone_markers').insert(markers);
      if (markersErr) return cors(JSON.stringify({ error: markersErr.message }), 500);
      sendResultsEmail(sb, clientId, 'HORMONES', parsed, firstNameHint, pdfBase64);
    }

    if (scanType === 'UNKNOWN') {
      return cors(JSON.stringify({ success: true, type: 'UNKNOWN', skipped: true }));
    }

    return cors(JSON.stringify({ success: true, type: scanType }));
  } catch (e) {
    return cors(JSON.stringify({ error: String(e) }), 500);
  }
});
