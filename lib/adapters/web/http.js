import { assert, DgaError } from '../../domain/errors.js';

export const DGA_API_PATH = '/api/dga';
const MAX_BODY = 256 * 1024;
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' } });

/** Transport-neutral command dispatcher; all state changes pass the same TaskService. */
export async function dispatchCommand(service, input = {}) {
  const { command } = input;
  switch (command) {
    case 'create_task': return service.createTask(input);
    case 'sync_issues': return service.syncIssueIntake(input);
    case 'accept_issue': return service.acceptIssue(input);
    case 'dismiss_issue': return service.dismissIssue(input);
    case 'request_approval': return service.requestApproval(input);
    case 'reject_approval': return service.rejectApproval(input);
    case 'execute_approval': return service.executeApproval(input);
    case 'retry': return service.retryTask(input);
    case 'cancel': return service.cancelTask(input);
    case 'confirm_stopped': return service.confirmStopped(input);
    case 'reconcile_effect': return service.reconcileEffect(input);
    case 'fresh_gate': return service.runFreshGate({ taskId: input.taskId, actor: input.actor });
    case 'record_check': return service.recordCheck(input);
    case 'record_review': return service.recordReview(input);
    case 'save_config': return service.saveConfig(input.config, input.actor);
    case 'tick': return service.tick();
    default: throw new DgaError('unknown_command', `unknown command: ${String(command).slice(0, 80)}`);
  }
}

/**
 * DSH owner-authenticated route handler. DSH's Connection grants exact /api fetch
 * routes to the authenticated owner only; the CSRF nonce additionally blocks
 * cross-site and non-browser invocation. Neither model tool output nor GitHub
 * Issue/comment content is consulted for approval.
 */
export function createDgaFetchHandler(service) {
  return async (request) => {
    try {
      if (request.method === 'GET') return json(200, { csrfToken: service.pageNonce, dashboard: service.dashboard() });
      if (request.method !== 'POST') return json(405, { error: 'method_not_allowed' });
      assert(request.headers.get('x-dga-csrf') === service.pageNonce, 'csrf_invalid', 'owner panel CSRF token is missing or invalid');
      assert((request.headers.get('content-type') ?? '').toLowerCase().startsWith('application/json'), 'content_type_invalid', 'Content-Type must be application/json');
      const raw = await request.text();
      assert(raw.length <= MAX_BODY, 'request_too_large', 'request body is too large');
      let input;
      try { input = JSON.parse(raw); } catch { assert(false, 'invalid_json', 'request body is not valid JSON'); }
      assert(input && typeof input === 'object' && !Array.isArray(input), 'invalid_json', 'request body must be an object');
      const result = await dispatchCommand(service, input);
      return json(200, { ok: true, result, dashboard: service.dashboard() });
    } catch (error) {
      const status = error.code === 'csrf_invalid' || error.code === 'content_type_invalid' || error.code === 'invalid_json' ? 403
        : ['task_not_found', 'approval_not_found', 'effect_not_found'].includes(error.code) ? 404
        : ['revision_conflict', 'approval_already_consumed', 'approval_exhausted', 'invalid_transition', 'approval_scope_mismatch', 'approval_expired', 'effect_state_unknown'].includes(error.code) ? 409 : 400;
      return json(status, { error: error.code ?? 'internal_error', message: String(error.message ?? 'request failed').slice(0, 2000) });
    }
  };
}

/** Register with DSH only when the real owner-authenticated Connection is present. */
export function registerDgaRoutes(ctx, service) {
  const connection = typeof ctx.get === 'function' ? ctx.get('connection') : ctx.connection;
  if (!connection?.fetch?.register) return false;
  const route = { path: DGA_API_PATH, methods: ['GET', 'POST'], requestBody: 'buffered', fetch: createDgaFetchHandler(service) };
  ctx.effect(() => connection.fetch.register(route), 'dga-controller: owner API');
  return true;
}
