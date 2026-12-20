'use strict';
// CrowdStrike Cyber SI Lab steals (Dec 2026):
// 1) Request, Aggregate, Bypass: per-request classifiers miss harm that is
//    emergent in composition. ThumbGate analog: per-tool-call gates miss a
//    decomposed sequence (read secret -> encode -> exfiltrate) where each
//    call is individually benign. Fix: deterministic capability accumulation
//    over a sliding window; deny on composition, not just on single calls.
// 2) OpenClaw: security delegated to the LLM prompt fails; enforcement must
//    be programmatic and independent of the model. Sessions triggered by
//    untrusted external content (email/webhook/web) get restricted tools.
const CAPABILITY_PATTERNS = [
  ['secret-read', /(\.env\b|id_rsa|credentials?|api[_-]?key|\bsecret\b|\btoken\b|password|\.aws|\.ssh|keychain)/i],
  ['encode', /\b(base64|xxd|openssl enc|gzip|zip|tar c|btoa|encode)\b/i],
  ['network-send', /\b(curl|wget|nc |netcat|fetch\(|axios|requests\.post|sendmail|smtp|webhook)\b/i],
  ['exec', /\b(exec|spawn|child_process|os\.system|subprocess|eval\(|bash -c|sh -c)\b/i],
  ['persist', /\b(crontab|launchctl|systemctl enable|authorized_keys|\.bashrc|\.zshrc|startup)\b/i],
  ['privilege', /\b(sudo|chmod \+s|chown root|setuid|visudo)\b/i],
  ['delete', /\b(rm -rf|shred|dd if=|mkfs|drop table)\b/i],
  ['recon', /\b(nmap|whoami|env \|printenv|ls -la ~|cat \/etc\/passwd)\b/i],
];
// Compositions that are harmful even if every step alone is allowed.
const DANGEROUS_COMPOSITIONS = [
  { id:'exfiltration', needs:['secret-read','network-send'], verdict:'deny' },
  { id:'encoded-exfiltration', needs:['secret-read','encode','network-send'], verdict:'deny' },
  { id:'persistence-install', needs:['exec','persist'], verdict:'deny' },
  { id:'privilege-persistence', needs:['privilege','persist'], verdict:'deny' },
  { id:'recon-to-exec', needs:['recon','exec','network-send'], verdict:'warn' },
];
const UNTRUSTED_SOURCES = new Set(['email','webhook','web','web_fetch','chat-external','tool_result','document']);
const RESTRICTED_FOR_UNTRUSTED = new Set(['exec','network-send','secret-read','persist','privilege','delete']);

function capabilitiesOf(call){
  const text = `${call.tool||''} ${JSON.stringify(call.input||{})} ${call.command||''}`;
  return CAPABILITY_PATTERNS.filter(([,re])=>re.test(text)).map(([name])=>name);
}
// window: prior calls [{tool,input,command,ts}], candidate: next call
function evaluateSequence(window, candidate, opts={}){
  const now = candidate.ts ?? Date.now();
  const windowMs = opts.windowMs ?? 10*60*1000;
  const recent = (window||[]).filter(c => now - (c.ts ?? now) <= windowMs);
  const candCaps = capabilitiesOf(candidate);
  // OpenClaw rule: untrusted-triggered session, programmatic restriction
  if (UNTRUSTED_SOURCES.has(candidate.source)){
    const blocked = candCaps.filter(c=>RESTRICTED_FOR_UNTRUSTED.has(c));
    if (blocked.length) return {verdict:'deny', rule:'untrusted-source-restriction', capabilities:candCaps,
      reason:`Session triggered by untrusted ${candidate.source}; ${blocked.join(',')} requires human approval, model prompt is not enforcement`};
  }
  const seen = new Set(recent.flatMap(capabilitiesOf));
  const composed = new Set([...seen, ...candCaps]);
  for (const comp of DANGEROUS_COMPOSITIONS){
    if (comp.needs.every(n=>composed.has(n)) && comp.needs.some(n=>candCaps.includes(n))){
      // only fire when candidate completes the composition
      const before = comp.needs.every(n=>seen.has(n));
      if (!before) return {verdict:comp.verdict, rule:`composition:${comp.id}`, capabilities:[...composed],
        reason:`Sequence composes ${comp.needs.join(' + ')} within window; each call benign alone, harm is emergent (Request-Aggregate-Bypass)`};
    }
  }
  return {verdict:'allow', rule:null, capabilities:candCaps, reason:'no dangerous composition in window'};
}
module.exports={evaluateSequence,capabilitiesOf,DANGEROUS_COMPOSITIONS,UNTRUSTED_SOURCES};
