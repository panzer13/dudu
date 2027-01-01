// A narrow adapter to public DSH session services. No dependency on DSH's timer plugin or harness protocols.
import { stat } from 'node:fs/promises';
import { pickModel } from '../dispatch/dsh-llm.mjs';
import { modelFor, shownNames, AGENTS, ACCESS_MODES } from '../home/agent-sessions.mjs';
import { withAbort } from '../../providers/async.mjs';
import { isHarness } from '../../providers/catalog.mjs';
import { modelChoices } from '../issues/models.mjs';
import { dshWorkspacePath } from '../../dudu-plugin/dsh-compat.mjs';

const modelIds = (groups) => [...new Set(groups.flatMap((group) => group.models.map((model) => model.id)))];
const reject = (code) => { throw Object.assign(new Error(code), { code, beforeSend: true }); };
// The task window has always listed these, greyed when they cannot be used. Every other harness is listed only while it can be used:
// a row for each tool a person does not have would be nine greyed rows.
const LISTED_WHEN_UNAVAILABLE = new Set(['claude', 'codex', 'pi', 'deepseek']);
/**
 * `modelOf(agent)` is the model a session is on. DSH resumes a session that is not loaded with its DEFAULT options (`agent.options`), not the model the session itself
 * recorded, so for a conversation that was set to another model those options say the wrong thing (the first timed run, which made the session and chose its model, was
 * delivered; every later one found "another model" and failed before sending, for an hour, 2026-11-10). The plugin passes the reading of the session's own record.
 * `dudu()` is the runner of the tasks 嘟嘟 does itself (home/task-session.mjs) or null while the conversation is not there: such a task needs no workspace and no session of DSH's to start with, its
 * runner makes the conversation of each run.
 */
export function createTaskHost({ dsh, registry, controller, agents, sessionIssues, access = () => 'danger-full-access', modelOf = (agent) => agent?.options, dudu = () => null }) {
  const projects = () => registry.list().map((item) => ({ id: item.id, name: item.title, path: dshWorkspacePath(registry, item) }));
  const read = (promise) => withAbort(promise, AbortSignal.timeout(12_000));
  const entryOf = (catalog, model) => catalog.groups.find((group) => group.id === model.provider)?.models.find((item) => item.id === model.model);
  /** The model with the level the task asks for, while the model has it; a level that is gone leaves the model on its own. */
  function levelled(task, catalog, model) {
    const wanted = task.reasoningEffort && entryOf(catalog, model)?.reasoning?.efforts?.find((effort) => effort.id === task.reasoningEffort);
    return wanted ? { ...model, reasoningEffort: wanted.id } : model;
  }
  const wantedModel = (task, catalog) => modelFor(task.agent, catalog, task.model ?? undefined, task.modelProvider) ?? reject('provider_unavailable');
  /** The names a task's model and level have in the catalog, to be shown where the catalog is not read. A level the model does not have is not saved. */
  function namesOf(task, catalog, model) {
    if (!task.model) return {};
    const entry = entryOf(catalog, model);
    const effort = entry?.reasoning?.efforts?.find((item) => item.id === task.reasoningEffort);
    if (task.reasoningEffort && !effort) reject('invalid_effort');
    return { modelName: entry?.name || model.model, ...(effort ? { effortName: effort.name || effort.id } : {}) };
  }
  async function workspace(task) {
    const project = projects().find((item) => item.path === task.project.path);
    if (!project || !(await stat(project.path).catch(() => null))?.isDirectory()) reject('invalid_project');
    return project;
  }
  async function existing(task, id) {
    const project = await workspace(task);
    // DSH 0.4 lets several workspaces start in one folder: the conversation may be in any of them.
    const listed = registry.list().some((item) => dshWorkspacePath(registry, item) === project.path && item.sessionIds.includes(id));
    if (!listed || id.startsWith('dudu-assistant-')) reject('invalid_session');
    let agent = agents.get(id);
    if (!agent) {
      const resolved = await controller.resolveAgent(id);
      if (resolved?.error) reject('invalid_session');
      agent = resolved?.agent ?? resolved;
    }
    const catalog = await read(dsh.models());
    const model = wantedModel(task, catalog);
    // Existing conversations keep their model and permissions. A timer never changes a busy conversation's configuration.
    const current = modelOf(agent);
    // A task that goes into an existing conversation and names no model of its own (the cron tools Claude is given make such tasks, providers/cron-tools.mjs) goes in on the model the conversation has: asking for the
    // provider's default would refuse it whenever the conversation is on another model, which the owner changes at will. A model of the task's own is still checked.
    if (task.model == null && task.target?.mode === 'existing') {
      const own = current?.model ? modelFor(task.agent, catalog, current.model) : null;
      if (own && own.provider === current.provider) return { project, model: own, catalog };
    }
    // A task that names a model and no route is not particular about it: the conversation's own is right when it has that model.
    if (task.model != null && !task.modelProvider && current?.model === task.model) {
      const own = modelFor(task.agent, catalog, task.model, current.provider);
      if (own) return { project, model: own, catalog };
    }
    if (current?.provider !== model.provider || current?.model !== model.model) reject('session_model_mismatch');
    return { project, model, catalog };
  }
  return {
    /**
     * Whether the conversation a task names is certainly not there any more: no workspace of DSH's registry lists it. The registry is built from DSH's stored sessions before it starts, `list()` reads memory, a live
     * conversation is in it and an archived one keeps its place, so a conversation that is not listed has been deleted (a failing registry says nothing: not gone). Asked before a firing, never a reason for a run.
     */
    gone(task) {
      if (task?.target?.mode !== 'existing') return false;
      try { return !registry.list().some((entry) => entry.sessionIds.includes(task.target.sessionId)); } catch { return false; }
    },
    async options({ includeSessions = true } = {}) {
      // Opening the editor needs no conversation scan. Load those only for an explicit existing target.
      const [catalog, listed] = await Promise.all([read(dsh.models()), includeSessions ? read(dsh.list()) : []]);
      const providers = Object.entries(AGENTS).map(([id, name]) => {
        const selected = modelFor(id, catalog);
        const groups = catalog.groups.filter((group) => id === 'deepseek' ? !isHarness(group.id) : group.id === id);
        return { id, name, available: Boolean(selected), models: modelIds(groups), modelChoices: modelChoices(groups) };
      }).filter((provider) => provider.available || LISTED_WHEN_UNAVAILABLE.has(provider.id));
      // 嘟嘟 itself comes first: it can use the models of the conversation routes (never Claude Code or Codex), as its own conversation does.
      const own = catalog.groups.filter((group) => !isHarness(group.id));
      providers.unshift({ id: 'dudu', name: '嘟嘟', available: Boolean(dudu()) && Boolean(pickModel(catalog)), models: modelIds(own), modelChoices: modelChoices(own) });
      const workspaces = projects();
      const bySession = listed.length ? sessionIssues?.() : null;
      const sessions = listed.filter((item) => {
        const id = item.sessionId ?? item.id;
        return id && !id.startsWith('dudu-assistant-') && registry.list().some((entry) => entry.sessionIds.includes(id));
      }).map((item) => {
        const id = item.sessionId ?? item.id;
        const projected = item.projections?.values?.title;
        const title = typeof projected === 'string' ? projected : projected?.title ?? item.title;
        const issue = bySession?.get(`dsh:${id}`);
        const values = item.projections?.values ?? {};
        // The session's own provider/model, read the same way a resumed task reads it (see `modelOf`'s comment above): what a
        // picked session is already on, so choosing one here can set the task's provider/model to match instead of leaving a
        // mismatch for `validate`'s `session_model_mismatch` to reject later.
        const selection = values.modelSelection?.next ?? values.modelSelection?.pending ?? values.modelSelection?.lastUsed ?? agents.get(id)?.options;
        return {
          id, title: title || id, workspaceId: registry.list().find((entry) => entry.sessionIds.includes(id))?.id,
          ...(issue?.parent ? { issue } : {}),
          agent: isHarness(selection?.provider) ? selection.provider : 'deepseek',
          ...(typeof selection?.model === 'string' && selection.model ? { model: selection.model, modelProvider: selection.provider } : {}),
          updatedAt: item.updatedAt ?? 0,
        };
      });
      // `probe`: a task may have a pre-check command. The phones show the field only for a plugin that takes it.
      return { providers, projects: workspaces, sessions, probe: true, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone };
    },
    async validate(task) {
      if (task.agent === 'dudu') {
        const { catalog, model } = await (dudu() ?? reject('provider_unavailable')).validate(task);
        return namesOf(task, catalog, model);
      }
      await workspace(task);
      if (task.target.mode === 'existing') {
        const { catalog, model } = await existing(task, task.target.sessionId);
        return namesOf(task, catalog, model);
      }
      const catalog = await read(dsh.models());
      return namesOf(task, catalog, wantedModel(task, catalog));
    },
    async deliver(task, run, checkpoint) {
      if (task.agent === 'dudu') return (dudu() ?? reject('provider_unavailable')).deliver(task, run, checkpoint);
      let sessionId = task.target.mode === 'existing' ? task.target.sessionId : task.target.mode === 'reuse' ? task.sessionId : null;
      let created = false;
      let workspaceId;
      let permission;
      try {
        await workspace(task);
        let model;
        let catalog;
        if (sessionId) {
          // The conversation's own model when the task names none (see `existing`): that is what the record keeps.
          ({ model, catalog } = await existing(task, sessionId));
          await dsh.unarchive(sessionId);
          // The task's own conversation takes the level the task has now; one the owner picked keeps the level it is on.
          if (task.target.mode === 'reuse' && task.reasoningEffort) {
            model = levelled(task, catalog, model);
            if (model.reasoningEffort) await dsh.selectModel(sessionId, model);
          }
        } else {
          catalog = await read(dsh.models());
          model = levelled(task, catalog, wantedModel(task, catalog));
          ({ sessionId } = await dsh.createSession({ cwd: task.project.path, title: task.title, workspaceTitle: task.project.name }));
          created = true;
          await dsh.selectModel(sessionId, model);
          permission = access();
          if (!ACCESS_MODES.includes(permission)) reject('invalid_access');
          await dsh.setAccess(sessionId, permission);
        }
        workspaceId = await dsh.workspaceOf(sessionId);
        await checkpoint(sessionId, { provider: model.provider, model: model.model, workspaceId, ...shownNames(catalog, model), ...(created ? { access: permission } : {}) });
      } catch (error) {
        if (created) await dsh.archive(sessionId, { stop: false }).catch(() => {});
        error.beforeSend = true;
        throw error;
      }
      // Any exception from this point could mean the prompt was accepted. The engine keeps it uncertain, without retrying it.
      await dsh.prompt(sessionId, task.prompt, { requestId: `dudu-task-${run.id}` });
      return { sessionId, workspaceId };
    },
  };
}
