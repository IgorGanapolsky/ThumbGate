# Gaetano Franco — Agent Reliability Reply

**Recipient:** Gaetano Franco <gtnfrnc@gmail.com>  
**Sender:** Igor Ganapolsky <igor@igorganapolsky.com>  
**Subject:** Re: Agent Reliability

---

### Outbound Draft (not sent)

Hi Gaetano,

Thanks for sharing the Agent Reliability work. I agree that post-action scoring reports on outcomes only after a call has run; a pre-action policy decision is made before a proposed call runs.

I built ThumbGate as an open-source, local-first policy and observability layer. It evaluates proposed tool calls in an agent pre-action hook and can allow, warn, or deny according to configured policies. It does not replace post-action scoring: the two operate at different points in the workflow. ThumbGate provides a pre-call decision and records the evaluation; Agent Reliability can analyze outcomes after execution.

I see a practical integration opportunity: connect the pre-action decision and policy context with your post-action scoring so teams can compare the policy decision with observed outcomes. We could start by mapping the event fields and agreeing on a small adapter or demo, then decide whether a joint integration listing or co-marketing makes sense.

Would you be open to a short call to compare the event models and choose a narrow integration to explore?

Best,

Igor Ganapolsky  
Founder, ThumbGate  
https://thumbgate.ai
