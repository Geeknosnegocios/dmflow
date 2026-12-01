import { createHash } from 'node:crypto';

/** A database scheduler gets a worker-only credential, never the general cron secret. */
export function workerToken(secret:string|undefined) {
  if(!secret?.trim())throw new Error('cron_secret_required');
  return createHash('sha256').update('dmflow-new-event-worker:v1\0').update(secret).digest('hex');
}
export function workerAuthorized(req:Request,secret:string|undefined) {
  if(!secret?.trim())return false;
  const auth=req.headers.get('authorization');
  return auth===`Bearer ${secret}`||auth===`Bearer ${workerToken(secret)}`;
}
