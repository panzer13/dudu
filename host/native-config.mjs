import { answerVersion } from './native-answer-version.mjs';

export const CONFIG_VERSION = 'config.v1';

// Stable config.v1 codes. Both apps ship these same defaults.
const BUILTIN = ['backlog', 'todo', 'in_progress', 'in_review', 'done', 'canceled'];
const PROGRESS = [null, null, 0.5, 0.75, null, null];

function workflowConfig(statuses, fail) {
  const customIds = [];
  let usesDefaults = statuses.length === BUILTIN.length;
  const rows = statuses.map((status, index) => {
    const type = BUILTIN.indexOf(status.type);
    if (type < 0) fail('UPSTREAM_UNAVAILABLE');
    const builtin = BUILTIN.indexOf(status.id);
    const id = builtin < 0 ? -customIds.push(status.id) : builtin;
    const row = { i: id };
    if (type !== builtin) row.t = type;
    if (status.name != null) row.n = status.name;
    if (status.color != null) row.c = status.color;
    const defaultProgress = builtin >= 0 ? PROGRESS[builtin] : null;
    const progress = status.iconProgress ?? defaultProgress;
    if (progress !== defaultProgress) row.p = progress;
    if (id !== index || Object.keys(row).length > 1 || (status.isDefault === true) !== (index === 1)) usesDefaults = false;
    if (status.isDefault) row.f = 1;
    return row;
  });
  return usesDefaults ? {} : { s: rows, ...(customIds.length ? { i: customIds } : {}) };
}

export async function readNativeConfig(readStatuses, params, fail) {
  if (Object.keys(params).some((key) => key !== 'v')
    || params.v !== undefined && (typeof params.v !== 'string' || !/^[a-f0-9]{16}$/u.test(params.v))) fail('BAD_REQUEST');
  const data = workflowConfig(await readStatuses(), fail);
  const version = answerVersion(data);
  return params.v === version ? { v: version } : { v: version, d: data };
}
