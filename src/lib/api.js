// Actions that need the server (MyOperator click-to-call, recordings, WhatsApp, AI, user admin).
// Live and local test: the Worker through src/api.ts. Demo: local stand-ins (demo/sim.js).
import { isDemo } from './db.js';
import { api as server } from '../api.ts';

const demo = async (path, body) => { const { demoApi } = await import('../demo/sim.js'); return demoApi(path, body); };

// {case_id} | {patient_id} | {callback_id}. The server calls MyOperator; the agent answers on their phone.
export const dial = (target) => (isDemo ? demo('/calls/dial', target) : server.dial(target));
export const sendQuote = (caseId, templateId, quotePdf = null) => (isDemo ? demo(`/cases/${caseId}/quote`, { template_id: templateId }) : server.sendQuote(caseId, templateId, quotePdf));
// Terms & Conditions PDF of one version, opened in a new tab (staff)
export const openTermsPdf = async (id) => {
  if (isDemo) throw new Error('The Terms PDF opens on the live site, not the demo');
  const res = await server.termsPdf(id);
  const url = URL.createObjectURL(await res.blob());
  window.open(url, '_blank', 'noopener');
  setTimeout(() => URL.revokeObjectURL(url), 60000);
};
export const sendMessage = (caseId, templateId) => (isDemo ? demo(`/cases/${caseId}/message`, { template_id: templateId }) : server.sendMessage(caseId, templateId));
export const confirmAssignedPerson = (deploymentId, note = null) => (isDemo ? demo(`/deployments/${deploymentId}/confirm-person`, { note }) : server.confirmAssignedPerson(deploymentId, note));
export const setAssignedPerson = (deploymentId, p = {}) => (isDemo ? demo(`/deployments/${deploymentId}/set-person`, p) : server.setAssignedPerson(deploymentId, p));
export const whatsappSession = () => (isDemo ? demo('/whatsapp/session', {}) : server.whatsappSession());
export const whatsappSessionAction = (body) => (isDemo ? demo('/whatsapp/session/action', body) : server.whatsappSessionAction(body));
export const sendWhatsAppChat = (body) => (isDemo ? demo('/whatsapp/send', body) : server.sendWhatsAppChat(body));
// Patient e-mail (Email page): Gmail SMTP on the server. The browser demo has no mail server and sends nothing.
export const sendEmail = (body) => (isDemo ? Promise.reject(new Error('E-mail is sent from the live site and the local test, not the demo')) : server.sendEmail(body));
export const syncEmail = () => (isDemo ? Promise.resolve({ ok: true, checked: 0, fetched: 0, skipped: 0 }) : server.syncEmail());
export const aiBrief = (caseId) => (isDemo ? demo(`/ai/cases/${caseId}/brief`, {}) : server.aiBrief(caseId));
export const aiRephrase = (caseId, text) => (isDemo ? Promise.resolve({ text }) : server.aiRephrase(caseId, text));
export const aiCall = (callId) => (isDemo ? demo(`/ai/calls/${callId}`, {}) : server.aiCall(callId));
export const aiCommand = (q) => (isDemo ? demo('/ai/command', { q }) : server.aiCommand(q));
export const aiExtract = (text) => (isDemo ? demo('/ai/extract-enquiry', { text }) : server.aiExtract(text));
export const aiCareAdvice = (body) => (isDemo ? demo('/ai/care-advice', body) : server.aiCareAdvice(body));
export const advisorCheck = () => (isDemo ? demo('/admin/ai/advisor-check', {}) : server.advisorCheck());
export const advisorCheckRun = (id) => (isDemo ? demo('/admin/ai/advisor-check/run', { id }) : server.advisorCheckRun(id));
// AI call summaries: on / off for the screens; key, model and the auto switch for admins and supervisors (Settings)
export const aiStatus = () => (isDemo ? Promise.resolve({ enabled: true, auto: true, demo: true }) : server.aiStatus());
export const aiSettings = () => (isDemo ? Promise.resolve({ demo: true, key: { set: false, source: null, value: null }, model: 'gemini-1.5-flash', live_model: 'gemini-3.5-transcribe-live', model_source: 'default', auto: true, stats: { done: 0, failed: 0, skipped: 0, waiting: 0 }, last_error: null }) : server.aiSettings());
export const saveAiSettings = (body) => (isDemo ? Promise.reject(new Error('Demo mode: AI is simulated in the browser')) : server.saveAiSettings(body));
export const testAi = () => (isDemo ? Promise.resolve({ ok: true, message: 'Demo mode: AI is simulated in the browser' }) : server.testAi());
// Outbound e-mail (Gmail SMTP). The demo sends nothing.
export const emailStatus = () => (isDemo ? Promise.resolve({ demo: true, ready: false, missing: [], last_mis: null }) : server.emailStatus());
export const saveEmailSettings = (body) => (isDemo ? Promise.reject(new Error('Demo mode: e-mail is sent only from the live site')) : server.saveEmailSettings(body));
export const testEmail = (debug, to) => (isDemo ? Promise.resolve({ ok: false, message: 'Demo mode: e-mail is sent only from the live site' }) : server.testEmail(debug, to));
export const createUser = (u) => (isDemo ? demo('/admin/users', u) : server.createUser(u));
export const webhookEvents = () => (isDemo ? demo('/admin/webhooks', {}) : server.webhookEvents());
export const webhookHealth = () => (isDemo ? Promise.resolve({ demo: true, last_event: null, last_sync_event: null, counts: { webhook_24h: 0, webhook_7d: 0, sync_24h: 0, sync_7d: 0, unapplied_7d: 0 }, failed: [], rejections: {}, sync: {}, alert: { hours: 4, window: '09:00 to 21:00 IST' } }) : server.webhookHealth());
export const integrations = () => (isDemo ? demo('/health', {}) : server.integrations());
// MyOperator connection (admin). The demo has no MyOperator account: it shows the screen with nothing configured.
const demoOnly = () => Promise.reject(new Error('Demo mode: MyOperator connects on the live site'));
export const ivrSettings = () => (isDemo ? Promise.resolve({ demo: true, enabled: false, flow_id: '', nodes: {}, missing_nodes: [], webhook_key_set: false }) : server.ivrSettings());
export const saveIvrSettings = (body) => (isDemo ? demoOnly() : server.saveIvrSettings(body));
export const setTelephony = (body) => (isDemo ? demoOnly() : server.setTelephony(body));
export const moSettings = () => (isDemo ? Promise.resolve({ demo: true, fields: [], webhook: { key: null, url: `${location.origin}/webhooks/myoperator`, url_with_key: null }, last_event: null, agents: { ops: 0, linked: 0 } }) : server.moSettings());
export const saveMoSettings = (body) => (isDemo ? demoOnly() : server.saveMoSettings(body));
export const syncMo = () => (isDemo ? demoOnly() : server.syncMo());
export const testWaba = () => (isDemo ? demoOnly() : server.testWaba());
export const testMo = () => (isDemo ? demoOnly() : server.testMo());
export const moUsers = () => (isDemo ? demoOnly() : server.moUsers());
export const linkMoUsers = (body) => (isDemo ? demoOnly() : server.linkMoUsers(body));
// Coordinator round: agent sends case back to coordinator
export const sendBackToCoordinator = (caseId, reason, note = null) => (isDemo ? demo('/rpc/send_back_to_coordinator', { p_case: caseId, p_reason: reason, p_note: note }) : server.rpc('send_back_to_coordinator', { p_case: caseId, p_reason: reason, p_note: note }));
// Coordinator review completion with outcome
export const coordinatorCompleteReview = (caseId, note, outcome) => (isDemo ? demo('/rpc/coordinator_complete_review', { p_case: caseId, p: { note, outcome } }) : server.rpc('coordinator_complete_review', { p_case: caseId, p: { note, outcome } }));
// Coordinator pull back case
export const pullBackToCoordinator = (caseId, reason) => (isDemo ? demo('/rpc/pull_back_to_coordinator', { p_case: caseId, p_reason: reason }) : server.rpc('pull_back_to_coordinator', { p_case: caseId, p_reason: reason }));

// Returns an object URL for the call recording (fetched with the login, so the provider link is never exposed)
export async function recordingUrl(callId) {
  if (isDemo) {
    const { demoRecording } = await import('../demo/sim.js');
    return demoRecording();
  }
  const res = await server.recording(callId);
  return URL.createObjectURL(await res.blob());
}
