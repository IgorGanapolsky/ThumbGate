'use strict';

const { createHash } = require('node:crypto');
const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function hashReply(candidate) {
  return digest({ subject: candidate.subject || '', body: candidate.body || '', to: candidate.to || [],
    cc: candidate.cc || [], bcc: candidate.bcc || [], inReplyToMessageId: candidate.inReplyToMessageId || '' });
}

// Context is built only from provider messages supplied to the sentinel.
// The fingerprint changes when the supplied conversation changes.
function buildConversationContext({ inbound = [], sent = [], relatedSent = [], relatedInbound = [] } = {}) {
  const entries = [
    ...inbound.map((message) => ({ message, role: 'inbound' })),
    ...sent.map((message) => ({ message, role: 'sent' })),
    ...relatedSent.map((message) => ({ message, role: 'related_sent' })),
    ...relatedInbound.map((message) => ({ message, role: 'related_inbound' })),
  ].map(({ message, role }) => ({
    role,
    id: String(message.messageId || ''),
    date: String(message.date || ''),
    subject: String(message.subject || ''),
    body: String(message.body || message.snippet || ''),
  })).sort((a, b) => (Date.parse(a.date) || 0) - (Date.parse(b.date) || 0)
    || a.id.localeCompare(b.id) || a.role.localeCompare(b.role));
  const fingerprint = digest(entries);
  const latestInbound = entries.filter((entry) => entry.role === 'inbound').at(-1) || null;
  const latestRelatedInbound = entries.filter((entry) => entry.role === 'related_inbound').at(-1) || null;
  const latestSent = entries.filter((entry) => entry.role === 'sent' || entry.role === 'related_sent').at(-1) || null;
  return {
    fingerprint,
    sourceCompleteness: 'provided_messages_only',
    requiresReview: sent.length > 0 || relatedSent.length > 0,
    latestInboundMessageId: latestInbound?.id || null,
    missingInboundIdentity: Boolean(latestInbound && !latestInbound.id),
    invalidMessageMetadata: entries.some((entry) => !entry.id || !Number.isFinite(Date.parse(entry.date))),
    newerRelatedInbound: Boolean(latestRelatedInbound && latestInbound && Date.parse(latestRelatedInbound.date) > Date.parse(latestInbound.date)),
    outboundAtOrAfterInbound: Boolean(latestSent && latestInbound && Date.parse(latestSent.date) >= Date.parse(latestInbound.date)),
    messages: entries.slice(-20).map((entry) => ({ ...entry, body: entry.body.slice(0, 1500) })),
    truncated: entries.length > 20 || entries.some((entry) => entry.body.length > 1500),
  };
}

function checkConversationReview(context, review) {
  if (!context?.requiresReview) return [];
  if (context.truncated) return ['conversation_context_truncated'];
  if (!review || review.fingerprint !== context.fingerprint) return ['prior_correspondence_review_required'];
  if (context.missingInboundIdentity) return ['inbound_message_identity_missing'];
  if (review.intent !== 'respond_to_latest' || !String(review.rationale || '').trim()) {
    return ['conversation_review_rationale_required'];
  }
  const requiredIds = context.messages.map((message) => message.id);
  if (requiredIds.some((id) => !id || !Array.isArray(review.reviewedMessageIds) || !review.reviewedMessageIds.includes(id))) {
    return ['conversation_review_evidence_incomplete'];
  }
  if (context.latestInboundMessageId && review.inReplyToMessageId !== context.latestInboundMessageId) {
    return ['reply_to_latest_inbound_required'];
  }
  return [];
}

function checkHistoryEvidence(context, evidence) {
  if (!context || context.truncated || context.invalidMessageMetadata || context.missingInboundIdentity || !context.latestInboundMessageId) {
    return ['conversation_history_incomplete'];
  }
  if (context.newerRelatedInbound) return ['newer_correspondence_requires_review'];
  if (context.outboundAtOrAfterInbound) return ['outbound_already_recorded'];
  if (!evidence || evidence.complete !== true || evidence.fingerprint !== context.fingerprint || !String(evidence.providerReference || '').trim()) {
    return ['provider_history_verification_required'];
  }
  const verifiedAt = Date.parse(evidence.verifiedAt);
  if (!Number.isFinite(verifiedAt) || verifiedAt > Date.now() || Date.now() - verifiedAt > 5 * 60 * 1000) {
    return ['provider_history_verification_expired'];
  }
  return [];
}

module.exports = { buildConversationContext, checkConversationReview, checkHistoryEvidence, hashReply };
