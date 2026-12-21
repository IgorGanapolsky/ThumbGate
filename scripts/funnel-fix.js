// Nightmare funnel fix Dec21: 38 checkout/0 paid, 1/78 retained.
// Rules: never per-block billing, catastrophic denies free, no price change.
function activationScore(e={}){let s=0;if(e.firstBlock)s+=40;if(e.ruleSaved)s+=30;if(e.secondSession)s+=30;return s}
function upsellMoment(e={}){ // show Pro only after proven value, max 1/day
  if(e.paid||e.shownToday) return null;
  if(e.blocks>=3||e.rules>=3||e.returnedLaterDay) return {cta:'Pro $19/mo — keep every learned rule',href:'/checkout/pro'};
  return null}
function checkoutRecovery(e={}){ // abandoned checkout: one honest nudge, no dark pattern
  if(e.paid||!e.checkoutStarted||e.nudges>=1) return null;
  return {subject:'Your ThumbGate Pro checkout is still open',body:'Free stays free. Pro $19/mo or $149/yr, cancel anytime, 7-day refund. No card charged yet.'}}
function retentionHook(e={}){return e.firstBlock&&!e.secondSession?{msg:'Rule saved. Next session ThumbGate blocks this before it runs — run thumbgate doctor to verify hooks.',action:'doctor'}:null}
module.exports={activationScore,upsellMoment,checkoutRecovery,retentionHook};
