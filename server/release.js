export function releaseState(r) {
  const steps = r.audit?.steps || [];
  const auditor = steps.find(s => s.id === 'ai2');
  if (r.accessKeys?.length || r.mode === 'Zugriff abgelaufen') return 'access';
  if (r.agentConflict || auditor?.detail === 'Auditor meldet einen Widerspruch. Fachliche Klärung erforderlich.') return 'red';
  if (!r.refs?.length ||
      steps.some(s => s.status === 'failed' || (s.id === 'gate' && s.status === 'blocked')) ||
      auditor?.status !== 'done' || !r.text || r.review?.status === 'rejected') return 'withheld';
  if (r.review?.status === 'confirmed') return 'green';
  if (r.review?.status === 'pending' || r.missing || r.warning || r.gap ||
      (r.score != null && r.score < (r.audit?.threshold ?? 70)) ||
      r.claims?.some(c => c.kind === 'offen')) return 'yellow';
  return 'green';
}
