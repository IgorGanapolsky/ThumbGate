'use strict';
// AI-hacks adoptions (Medium Jun 25 2026, hype rejected): briefs not questions,
// lost-in-the-middle anchoring, self-review loop, negative constraints, format template.
function buildBrief({role,task,constraints=[],negative=[],format,context=''}={}){
  if(!role||!task) throw new Error('role and task required - brief, not question');
  const critical=constraints[0]||task;
  const lines=[`CRITICAL: ${critical}`,`You are ${role}.`,`Task: ${task}`];
  if(context) lines.push('Context:',context);
  if(constraints.length) lines.push('Constraints:',...constraints.map(c=>'- '+c));
  if(negative.length) lines.push('Do not:',...negative.map(c=>'- '+c));
  if(format) lines.push('Format exactly as:',format);
  lines.push(`Reminder - CRITICAL: ${critical}`); // back-load: recency anchor
  return lines.join('\n');
}
function selfReviewPrompts(){return [
 'List every factual claim you are not 100% certain about, tier each Verified/Reported/Expected/Unknown.',
 'What important aspects did you not address?',
 'Produce final corrected version incorporating the audit; retract uncited Verified claims.'];}
function validateApproachPrompt(task){return `Before generating, briefly state approach and assumptions for: ${task}. Flag misinterpretation risk.`;}
function reasoningMode({stakes='low',complexity='low'}={}){
  return (stakes==='high'||complexity==='high')?'extended':'standard';} // match mode to cost of being wrong
module.exports={buildBrief,selfReviewPrompts,validateApproachPrompt,reasoningMode};
