export { membershipPlugin } from './plugin.js'
export { cancelMembership, changeMembership, getBackers, handleStripeEvent, membershipOf, myMembership, portalLink, startCheckout, type Backer, type BackerGroup, type Choice } from './api.js'
export { RENEWAL_CONSENT_OUTDATED, RENEWAL_CONSENT_REQUIRED, defaultRenewalText, renewalConsentFor, renewalTextVersion, sendRenewalReminders, type RenewalReminderResult } from './renewal.js'
export type { CanManage, Interval, MembershipPluginOptions, MembershipRecord, MembershipStatus, PaymentRecord, RenewalConsentRecord, RenewalReminderArgs, ResolvedMembership, StripeEvent, StripeLike, StripeSubscription } from './types.js'
