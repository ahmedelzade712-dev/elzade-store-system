import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";
import { inboxLabelTestWindowOpen, summarizeInboxLabels } from "../supabase/functions/_shared/adoraInboxLabelDiagnostics.mjs";
import { createEchoWebhook } from "../supabase/functions/_shared/adoraOrderWebhook.mjs";

const scope = { pageId: "10101", instagramBusinessId: "20202", igsid: "30303", messengerPsid: "40404", labelId: "50505" };
const secret = "fixture-secret";
const value = { label: { id: scope.labelId, name: "private-label" }, user: { id: scope.igsid, name: "private-name" }, contact_id: "60606", action: "add", text: "private-text" };
const changes = (object, id, data = value) => ({
  object, entry: [{ id, changes: [{ field: "inbox_labels", value: data }] }],
});

test("temporary label diagnostic captures alternate identities under the approved account and label", () => {
  const scoped = { ...scope, captureExactLabel: true };
  const payload = changes("page", scope.pageId, { ...value, conversation_id: "t_fixture" });
  const record = summarizeInboxLabels(payload, scoped).records[0];
  assert.deepEqual(record.testIdentity, {
    user: { id: scope.igsid, matchesIGSID: true },
    contactId: { id: "60606", matchesIGSID: false },
    conversationId: { id: "t_fixture", matchesIGSID: false },
  });
  const alternate = summarizeInboxLabels(changes("instagram", scope.instagramBusinessId, {
    ...value, user: { id: "70707" }, timestamp: 1796659200000,
  }), scoped).records[0];
  assert.deepEqual(alternate.testIdentity.user, { id: "70707", matchesIGSID: false });
  assert.equal(alternate.eventTime, 1796659200000);
  assert.equal(summarizeInboxLabels(changes("page", scope.pageId, {
    ...value, label: { id: "70707" },
  }), scoped), null);
  assert.equal(summarizeInboxLabels(changes("instagram", "90909"), scoped), null);
  assert.equal(summarizeInboxLabels(changes("page", scope.pageId, { user: value.user }), scoped), null);
});

test("temporary label window fails closed outside its bounded interval", () => {
  const start = "2026-12-09T12:00:00Z", end = "2026-12-09T12:15:00Z";
  assert.equal(inboxLabelTestWindowOpen(start, end, Date.parse(start)), true);
  assert.equal(inboxLabelTestWindowOpen(start, end, Date.parse(end)), false);
  assert.equal(inboxLabelTestWindowOpen(start, end, Date.parse(start) - 1), false);
  assert.equal(inboxLabelTestWindowOpen("", end, Date.parse(start)), false);
  assert.equal(inboxLabelTestWindowOpen(start, "2026-12-09T12:21:00Z", Date.parse(start)), false);
});

test("reports the documented Page envelope and Instagram equivalents with redacted comparisons", () => {
  const page = summarizeInboxLabels(changes("page", scope.pageId, {
    ...value, user: { id: scope.messengerPsid }, action: "remove",
  }), scope);
  assert.equal(page.object, "page");
  assert.equal(page.records[0].action, "remove");
  assert.equal(page.records[0].identifiers.user.matchesMessengerControl, true);
  const instagram = summarizeInboxLabels({
    object: "instagram", entry: [{ id: scope.instagramBusinessId, messaging: [{ inbox_labels: value }] }],
  }, scope);
  assert.equal(instagram.records[0].envelope, "entry.messaging.inbox_labels");
  assert.equal(instagram.records[0].identifiers.user.matchesInstagramCustomer, true);
  assert.deepEqual(instagram.records[0].identifiers.contactId, {
    matchesInstagramCustomer: false, matchesMessengerControl: false,
  });
  assert.equal(summarizeInboxLabels(changes("instagram", scope.instagramBusinessId), scope).records[0].envelope, "entry.changes");
  assert.doesNotMatch(JSON.stringify([page, instagram]), /private-|10101|20202|30303|40404|50505|60606/);
});

test("requires approved account, exact label ID and an inbox_labels discriminator", () => {
  for (const payload of [
    changes("instagram", scope.pageId),
    changes("page", "70707"),
    changes("page", scope.pageId, { ...value, label_id: "70707" }),
    { object: "page", entry: [{ id: scope.pageId, messaging: [{ message: value }] }] },
  ]) assert.equal(summarizeInboxLabels(payload, scope), null);
  const payload = changes("page", scope.pageId, { ...value, action: "private-action" });
  payload.entry[0].changes = Array(25).fill(payload.entry[0].changes[0]);
  const result = summarizeInboxLabels(payload, scope);
  assert.equal(result.records.length, 20);
  assert.equal(result.truncated, true);
  assert.equal(result.records[0].action, "unknown");
  const unexpected = { label: { name: "private-label" }, user: { id: "90909" }, action: "private-action" };
  const unknown = summarizeInboxLabels(changes("page", scope.pageId, unexpected), scope).records[0];
  assert.equal(unknown.status, "unrecognized");
  assert.equal(unknown.shape.labelObject, true);
  assert.equal(unknown.shape.userObject, true);
  assert.equal(unknown.identifiers, undefined);
  assert.equal(unknown.action, undefined);
  assert.doesNotMatch(JSON.stringify(unknown), /90909|private-/);
  const unfamiliar = summarizeInboxLabels({
    object: "instagram", entry: [{ id: scope.instagramBusinessId, inbox_labels: [unexpected] }],
  }, scope).records[0];
  assert.equal(unfamiliar.envelope, "entry.inbox_labels");
  assert.equal(unfamiliar.shape.valueArray, true);
});

test("only signed requests reach enabled diagnostics, and label events perform no business work", async () => {
  const logs = [];
  const work = [];
  const options = {
    pageId: scope.pageId, psid: scope.messengerPsid, appSecret: secret,
    accept: () => work.push("accept"), process: () => work.push("process"),
    cleanup: () => work.push("cleanup"), defer: () => work.push("defer"),
  };
  const handler = createEchoWebhook({ ...options, diagnoseInboxLabels: payload => {
    const summary = summarizeInboxLabels(payload, scope);
    if (summary) logs.push(summary);
  } });
  function request(payload, signed) {
    const body = JSON.stringify(payload);
    return new Request("https://local.invalid/", { method: "POST", body, headers: signed ? {
      "x-hub-signature-256": "sha256=" + createHmac("sha256", secret).update(body).digest("hex"),
    } : {} });
  }
  const page = changes("page", scope.pageId);
  assert.equal((await handler(request(page, false))).status, 403);
  assert.equal((await createEchoWebhook(options)(request(page, true))).status, 200);
  assert.equal(logs.length, 0);
  assert.equal((await handler(request(page, true))).status, 200);
  assert.equal((await handler(request(changes("instagram", scope.instagramBusinessId), true))).status, 200);
  assert.deepEqual(logs.map(log => log.object), ["page", "instagram"]);
  assert.deepEqual(work, []);
});
