/* eslint-disable */
/**
 * Generated `api` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type * as _deleteUserTypeAssertion from "../_deleteUserTypeAssertion.js";
import type * as accessReviewNotices from "../accessReviewNotices.js";
import type * as actions_backfillDashboardRelevant from "../actions/backfillDashboardRelevant.js";
import type * as actions_backfillVideoEditorStorageCounter from "../actions/backfillVideoEditorStorageCounter.js";
import type * as actions_resendMetrics from "../actions/resendMetrics.js";
import type * as actions_resendSuppressionList from "../actions/resendSuppressionList.js";
import type * as adhocVideoActions from "../adhocVideoActions.js";
import type * as admin from "../admin.js";
import type * as adminMigration from "../adminMigration.js";
import type * as adminOnboarding from "../adminOnboarding.js";
import type * as adminRefunds from "../adminRefunds.js";
import type * as adminWorkspaces from "../adminWorkspaces.js";
import type * as audit_deletedUserAudit from "../audit/deletedUserAudit.js";
import type * as audit_recordingRetentionAudit from "../audit/recordingRetentionAudit.js";
import type * as audit_recordingTransferAudit from "../audit/recordingTransferAudit.js";
import type * as audit_sessionWorkspaceAudit from "../audit/sessionWorkspaceAudit.js";
import type * as audit_videoRoomNameAudit from "../audit/videoRoomNameAudit.js";
import type * as auditLog from "../auditLog.js";
import type * as bookings from "../bookings.js";
import type * as cleanup from "../cleanup.js";
import type * as cleanup_chatFileRetention from "../cleanup/chatFileRetention.js";
import type * as cleanup_postMigrationStorageCleanup from "../cleanup/postMigrationStorageCleanup.js";
import type * as cleanup_workspaceB2OrphanSweep from "../cleanup/workspaceB2OrphanSweep.js";
import type * as cleanup_workspaceB2Retention from "../cleanup/workspaceB2Retention.js";
import type * as clerkDeletion from "../clerkDeletion.js";
import type * as contacts from "../contacts.js";
import type * as crons from "../crons.js";
import type * as dailyRecordingActions from "../dailyRecordingActions.js";
import type * as digest from "../digest.js";
import type * as digestActions from "../digestActions.js";
import type * as discordActionQueue from "../discordActionQueue.js";
import type * as exportActions from "../exportActions.js";
import type * as exportMaintenance from "../exportMaintenance.js";
import type * as firstContactSla from "../firstContactSla.js";
import type * as hdIdentityRepair from "../hdIdentityRepair.js";
import type * as hdInvitations from "../hdInvitations.js";
import type * as hdShareLinks from "../hdShareLinks.js";
import type * as heartbeats from "../heartbeats.js";
import type * as http from "../http.js";
import type * as inCallNotifications from "../inCallNotifications.js";
import type * as instructorResources from "../instructorResources.js";
import type * as instructorUploads from "../instructorUploads.js";
import type * as instructors from "../instructors.js";
import type * as kajabiPurchaseInbox from "../kajabiPurchaseInbox.js";
import type * as legacyMappings from "../legacyMappings.js";
import type * as lib_activeUser from "../lib/activeUser.js";
import type * as lib_authorDisplay from "../lib/authorDisplay.js";
import type * as lib_b2WorkspaceCredentials from "../lib/b2WorkspaceCredentials.js";
import type * as lib_b2WorkspaceUpload from "../lib/b2WorkspaceUpload.js";
import type * as lib_deletionEffects from "../lib/deletionEffects.js";
import type * as lib_inventory from "../lib/inventory.js";
import type * as lib_neetocalWebhook from "../lib/neetocalWebhook.js";
import type * as lib_onboardingReminderEligibility from "../lib/onboardingReminderEligibility.js";
import type * as lib_recordingHealthDigest from "../lib/recordingHealthDigest.js";
import type * as lib_recordingHealthPolicy from "../lib/recordingHealthPolicy.js";
import type * as lib_refundEmail from "../lib/refundEmail.js";
import type * as lib_seatLifecycle from "../lib/seatLifecycle.js";
import type * as lib_seminarPolicy from "../lib/seminarPolicy.js";
import type * as lib_serviceAuth from "../lib/serviceAuth.js";
import type * as lib_sessionPackProduct from "../lib/sessionPackProduct.js";
import type * as lib_sessionWorkspace from "../lib/sessionWorkspace.js";
import type * as lib_supportInboxDigest from "../lib/supportInboxDigest.js";
import type * as lib_supportInboxPolicy from "../lib/supportInboxPolicy.js";
import type * as lib_workspaceImageSet from "../lib/workspaceImageSet.js";
import type * as lib_workspaceLinkSet from "../lib/workspaceLinkSet.js";
import type * as migrationQueries from "../migrationQueries.js";
import type * as migrations from "../migrations.js";
import type * as migrations_backfillRecordingExpiry from "../migrations/backfillRecordingExpiry.js";
import type * as monthlyStorageCosts from "../monthlyStorageCosts.js";
import type * as mutations_backfillDashboardRelevant from "../mutations/backfillDashboardRelevant.js";
import type * as mutations_backfillVideoEditorStorageCounter from "../mutations/backfillVideoEditorStorageCounter.js";
import type * as mutations_dailyEmailMetrics from "../mutations/dailyEmailMetrics.js";
import type * as mutations_http from "../mutations/http.js";
import type * as mutations_reconcileRunState from "../mutations/reconcileRunState.js";
import type * as mutations_suppressionEvents from "../mutations/suppressionEvents.js";
import type * as neetocal from "../neetocal.js";
import type * as neetocalSyntheticProof from "../neetocalSyntheticProof.js";
import type * as notifications from "../notifications.js";
import type * as notificationsCenter from "../notificationsCenter.js";
import type * as onboardingArtworkExports from "../onboardingArtworkExports.js";
import type * as onboardingFollowUps from "../onboardingFollowUps.js";
import type * as onboardingQuestionnaire from "../onboardingQuestionnaire.js";
import type * as onboardingQuestionnaireActions from "../onboardingQuestionnaireActions.js";
import type * as onboardingReminderReview from "../onboardingReminderReview.js";
import type * as onboardingWorkExamples from "../onboardingWorkExamples.js";
import type * as onboardingWorkExamplesActions from "../onboardingWorkExamplesActions.js";
import type * as opsAlerts from "../opsAlerts.js";
import type * as orders from "../orders.js";
import type * as packAttention from "../packAttention.js";
import type * as payments from "../payments.js";
import type * as products from "../products.js";
import type * as queries_emailHealth from "../queries/emailHealth.js";
import type * as queries_http from "../queries/http.js";
import type * as queries_suppressionListQueries from "../queries/suppressionListQueries.js";
import type * as rateLimits from "../rateLimits.js";
import type * as recordingHealth from "../recordingHealth.js";
import type * as recordingHealthDigest from "../recordingHealthDigest.js";
import type * as recordingReadyNotifications from "../recordingReadyNotifications.js";
import type * as recordingRetention from "../recordingRetention.js";
import type * as recordingsReconciliation from "../recordingsReconciliation.js";
import type * as refundFixtures from "../refundFixtures.js";
import type * as repairs_workspaceContentRestore from "../repairs/workspaceContentRestore.js";
import type * as seatReservations from "../seatReservations.js";
import type * as seed from "../seed.js";
import type * as seminars from "../seminars.js";
import type * as sessionNotifications from "../sessionNotifications.js";
import type * as sessionPacks from "../sessionPacks.js";
import type * as sessions from "../sessions.js";
import type * as storageCounter from "../storageCounter.js";
import type * as storageInventory from "../storageInventory.js";
import type * as storageRestore from "../storageRestore.js";
import type * as stripeFailedPayments from "../stripeFailedPayments.js";
import type * as studentInvitations from "../studentInvitations.js";
import type * as studentOnboarding from "../studentOnboarding.js";
import type * as studentSessionCounts from "../studentSessionCounts.js";
import type * as supportInboxShadow from "../supportInboxShadow.js";
import type * as tier2Digest from "../tier2Digest.js";
import type * as unlinkedBuyerDigest from "../unlinkedBuyerDigest.js";
import type * as unlinkedBuyers from "../unlinkedBuyers.js";
import type * as userIdentities from "../userIdentities.js";
import type * as users from "../users.js";
import type * as videoEditorAssignments from "../videoEditorAssignments.js";
import type * as videoSessionExpiry from "../videoSessionExpiry.js";
import type * as waitlist from "../waitlist.js";
import type * as webhookEvents from "../webhookEvents.js";
import type * as workspaceActions from "../workspaceActions.js";
import type * as workspaceConstants from "../workspaceConstants.js";
import type * as workspaceStorage from "../workspaceStorage.js";
import type * as workspaces from "../workspaces.js";

import type {
  ApiFromModules,
  FilterApi,
  FunctionReference,
} from "convex/server";

declare const fullApi: ApiFromModules<{
  _deleteUserTypeAssertion: typeof _deleteUserTypeAssertion;
  accessReviewNotices: typeof accessReviewNotices;
  "actions/backfillDashboardRelevant": typeof actions_backfillDashboardRelevant;
  "actions/backfillVideoEditorStorageCounter": typeof actions_backfillVideoEditorStorageCounter;
  "actions/resendMetrics": typeof actions_resendMetrics;
  "actions/resendSuppressionList": typeof actions_resendSuppressionList;
  adhocVideoActions: typeof adhocVideoActions;
  admin: typeof admin;
  adminMigration: typeof adminMigration;
  adminOnboarding: typeof adminOnboarding;
  adminRefunds: typeof adminRefunds;
  adminWorkspaces: typeof adminWorkspaces;
  "audit/deletedUserAudit": typeof audit_deletedUserAudit;
  "audit/recordingRetentionAudit": typeof audit_recordingRetentionAudit;
  "audit/recordingTransferAudit": typeof audit_recordingTransferAudit;
  "audit/sessionWorkspaceAudit": typeof audit_sessionWorkspaceAudit;
  "audit/videoRoomNameAudit": typeof audit_videoRoomNameAudit;
  auditLog: typeof auditLog;
  bookings: typeof bookings;
  cleanup: typeof cleanup;
  "cleanup/chatFileRetention": typeof cleanup_chatFileRetention;
  "cleanup/postMigrationStorageCleanup": typeof cleanup_postMigrationStorageCleanup;
  "cleanup/workspaceB2OrphanSweep": typeof cleanup_workspaceB2OrphanSweep;
  "cleanup/workspaceB2Retention": typeof cleanup_workspaceB2Retention;
  clerkDeletion: typeof clerkDeletion;
  contacts: typeof contacts;
  crons: typeof crons;
  dailyRecordingActions: typeof dailyRecordingActions;
  digest: typeof digest;
  digestActions: typeof digestActions;
  discordActionQueue: typeof discordActionQueue;
  exportActions: typeof exportActions;
  exportMaintenance: typeof exportMaintenance;
  firstContactSla: typeof firstContactSla;
  hdIdentityRepair: typeof hdIdentityRepair;
  hdInvitations: typeof hdInvitations;
  hdShareLinks: typeof hdShareLinks;
  heartbeats: typeof heartbeats;
  http: typeof http;
  inCallNotifications: typeof inCallNotifications;
  instructorResources: typeof instructorResources;
  instructorUploads: typeof instructorUploads;
  instructors: typeof instructors;
  kajabiPurchaseInbox: typeof kajabiPurchaseInbox;
  legacyMappings: typeof legacyMappings;
  "lib/activeUser": typeof lib_activeUser;
  "lib/authorDisplay": typeof lib_authorDisplay;
  "lib/b2WorkspaceCredentials": typeof lib_b2WorkspaceCredentials;
  "lib/b2WorkspaceUpload": typeof lib_b2WorkspaceUpload;
  "lib/deletionEffects": typeof lib_deletionEffects;
  "lib/inventory": typeof lib_inventory;
  "lib/neetocalWebhook": typeof lib_neetocalWebhook;
  "lib/onboardingReminderEligibility": typeof lib_onboardingReminderEligibility;
  "lib/recordingHealthDigest": typeof lib_recordingHealthDigest;
  "lib/recordingHealthPolicy": typeof lib_recordingHealthPolicy;
  "lib/refundEmail": typeof lib_refundEmail;
  "lib/seatLifecycle": typeof lib_seatLifecycle;
  "lib/seminarPolicy": typeof lib_seminarPolicy;
  "lib/serviceAuth": typeof lib_serviceAuth;
  "lib/sessionPackProduct": typeof lib_sessionPackProduct;
  "lib/sessionWorkspace": typeof lib_sessionWorkspace;
  "lib/supportInboxDigest": typeof lib_supportInboxDigest;
  "lib/supportInboxPolicy": typeof lib_supportInboxPolicy;
  "lib/workspaceImageSet": typeof lib_workspaceImageSet;
  "lib/workspaceLinkSet": typeof lib_workspaceLinkSet;
  migrationQueries: typeof migrationQueries;
  migrations: typeof migrations;
  "migrations/backfillRecordingExpiry": typeof migrations_backfillRecordingExpiry;
  monthlyStorageCosts: typeof monthlyStorageCosts;
  "mutations/backfillDashboardRelevant": typeof mutations_backfillDashboardRelevant;
  "mutations/backfillVideoEditorStorageCounter": typeof mutations_backfillVideoEditorStorageCounter;
  "mutations/dailyEmailMetrics": typeof mutations_dailyEmailMetrics;
  "mutations/http": typeof mutations_http;
  "mutations/reconcileRunState": typeof mutations_reconcileRunState;
  "mutations/suppressionEvents": typeof mutations_suppressionEvents;
  neetocal: typeof neetocal;
  neetocalSyntheticProof: typeof neetocalSyntheticProof;
  notifications: typeof notifications;
  notificationsCenter: typeof notificationsCenter;
  onboardingArtworkExports: typeof onboardingArtworkExports;
  onboardingFollowUps: typeof onboardingFollowUps;
  onboardingQuestionnaire: typeof onboardingQuestionnaire;
  onboardingQuestionnaireActions: typeof onboardingQuestionnaireActions;
  onboardingReminderReview: typeof onboardingReminderReview;
  onboardingWorkExamples: typeof onboardingWorkExamples;
  onboardingWorkExamplesActions: typeof onboardingWorkExamplesActions;
  opsAlerts: typeof opsAlerts;
  orders: typeof orders;
  packAttention: typeof packAttention;
  payments: typeof payments;
  products: typeof products;
  "queries/emailHealth": typeof queries_emailHealth;
  "queries/http": typeof queries_http;
  "queries/suppressionListQueries": typeof queries_suppressionListQueries;
  rateLimits: typeof rateLimits;
  recordingHealth: typeof recordingHealth;
  recordingHealthDigest: typeof recordingHealthDigest;
  recordingReadyNotifications: typeof recordingReadyNotifications;
  recordingRetention: typeof recordingRetention;
  recordingsReconciliation: typeof recordingsReconciliation;
  refundFixtures: typeof refundFixtures;
  "repairs/workspaceContentRestore": typeof repairs_workspaceContentRestore;
  seatReservations: typeof seatReservations;
  seed: typeof seed;
  seminars: typeof seminars;
  sessionNotifications: typeof sessionNotifications;
  sessionPacks: typeof sessionPacks;
  sessions: typeof sessions;
  storageCounter: typeof storageCounter;
  storageInventory: typeof storageInventory;
  storageRestore: typeof storageRestore;
  stripeFailedPayments: typeof stripeFailedPayments;
  studentInvitations: typeof studentInvitations;
  studentOnboarding: typeof studentOnboarding;
  studentSessionCounts: typeof studentSessionCounts;
  supportInboxShadow: typeof supportInboxShadow;
  tier2Digest: typeof tier2Digest;
  unlinkedBuyerDigest: typeof unlinkedBuyerDigest;
  unlinkedBuyers: typeof unlinkedBuyers;
  userIdentities: typeof userIdentities;
  users: typeof users;
  videoEditorAssignments: typeof videoEditorAssignments;
  videoSessionExpiry: typeof videoSessionExpiry;
  waitlist: typeof waitlist;
  webhookEvents: typeof webhookEvents;
  workspaceActions: typeof workspaceActions;
  workspaceConstants: typeof workspaceConstants;
  workspaceStorage: typeof workspaceStorage;
  workspaces: typeof workspaces;
}>;

/**
 * A utility for referencing Convex functions in your app's public API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = api.myModule.myFunction;
 * ```
 */
export declare const api: FilterApi<
  typeof fullApi,
  FunctionReference<any, "public">
>;

/**
 * A utility for referencing Convex functions in your app's internal API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = internal.myModule.myFunction;
 * ```
 */
export declare const internal: FilterApi<
  typeof fullApi,
  FunctionReference<any, "internal">
>;

export declare const components: {
  migrations: import("@convex-dev/migrations/_generated/component.js").ComponentApi<"migrations">;
  rateLimiter: import("@convex-dev/rate-limiter/_generated/component.js").ComponentApi<"rateLimiter">;
};
