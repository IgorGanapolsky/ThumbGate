const t=require('node:test'),a=require('node:assert'),f=require('../scripts/funnel-fix');
t('upsell only after value',()=>{a.equal(f.upsellMoment({blocks:1}),null);a.ok(f.upsellMoment({blocks:3}))});
t('no upsell spam/paid',()=>{a.equal(f.upsellMoment({blocks:9,shownToday:1}),null);a.equal(f.upsellMoment({blocks:9,paid:1}),null)});
t('recovery once',()=>{a.ok(f.checkoutRecovery({checkoutStarted:1}));a.equal(f.checkoutRecovery({checkoutStarted:1,nudges:1}),null)});
t('retention hook',()=>{a.ok(f.retentionHook({firstBlock:1}));a.equal(f.retentionHook({firstBlock:1,secondSession:1}),null)});
