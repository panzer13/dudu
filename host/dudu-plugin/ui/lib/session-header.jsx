import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { mirrorNativeSlot } from './native-slots.js';
import { Scope } from './scope.jsx';

export const ISSUE_HEADER_SLOT = 'dudu.issue.header.actions';
export const ISSUE_UTILITIES_SLOT = 'dudu.issue.header.utilities';
const PANEL_TOGGLE = 'dudu.issue.panel.toggle';
const PANEL_BODY = 'dudu.issue.panel.body';
/** The id of the control of a conversation's scheduled tasks in the host's header slot (`client.js`), which this dialog shows too. */
export const TASKS_ENTRY = 'dudu:session-tasks';

/** Reuse the host's live team, subagent catalog and jobs controls, including their stores, locale and body portals. */
export function installIssueHeader(ctx, h) {
  // Only hosts with the native panel declare its section slot. Keep the old header actions on earlier builds.
  const panel = ctx.slots.inject('conversation.session.panel.section', () => ctx.slots.inject(ISSUE_UTILITIES_SLOT, () => {
    const header = ctx.slots.register({
      name: ISSUE_UTILITIES_SLOT, id: 'dudu:session-panel', order: -10, locale: 'sessionPanel',
      children: {
        [PANEL_TOGGLE]: { kind: 'list', scope: 'session' },
        [PANEL_BODY]: { kind: 'single', scope: 'session' },
      },
    }, SessionPanelPopover);
    const toggle = mirrorNativeSlot(ctx, h, 'conversation.session.header.utilities', PANEL_TOGGLE,
      (NativeToggle, { triggerRef, ...props }) => (
        <div ref={triggerRef} className="dudu-host-conversation shrink-0" data-dudu-session-header-action="session-panel">
          <NativeToggle {...props} />
        </div>
      ),
      entry => entry.options.id === 'session-panel');
    const body = mirrorNativeSlot(ctx, h, 'conversation.chat.aside', PANEL_BODY, undefined,
      entry => Boolean(entry.children?.['conversation.session.panel.section']));
    return () => { body(); toggle(); header(); };
  }));
  const source = 'conversation.session.header.actions';
  const actions = mirrorNativeSlot(ctx, h, source, ISSUE_HEADER_SLOT, (NativeAction, props, id) => id === TASKS_ENTRY
    // Dudu's own control opens a list of its own, above this dialog's shade (`session-tasks.css`); it only has to be seen as an open header action, so that Escape closes it before the dialog.
    ? h('div', { className: 'shrink-0', 'data-dudu-session-header-action': id }, h(NativeAction, props))
    : h(IssueHeaderAction, {
    ...props, kind: id, NativeAction,
    ...(id === 'subagent-catalog' ? {
      openChild: (address) => {
        props.openChild(address);
        props.onNavigate?.();
      },
      ...(props.openChildAside ? {
        openChildAside: (address) => {
          props.openChildAside(address);
          props.onNavigate?.();
        },
      } : {}),
    } : {}),
    // DSH's action only navigates from its main view. This retained conversation is also a visible owner.
    openTeammate: (sessionId, childSessionId) => {
      const parentSessionId = ctx.sessions.binding(sessionId)?.session.getSnapshot().subagent?.address.parentSessionId ?? sessionId;
      ctx.uiWorkspace.openSession(childSessionId === parentSessionId ? parentSessionId : {
        parentSessionId, childSessionId, mode: 'continuable',
      });
      props.onNavigate?.();
    },
  }), (entry) => ['agent-team', 'subagent-catalog', 'job-list', TASKS_ENTRY].includes(entry.options.id));
  return () => { actions(); panel(); };
}

function SessionPanelPopover({ sessionId, renderSlot, onNavigate }) {
  const [open, setOpen] = useState(false);
  const trigger = useRef(null);
  const surface = useRef(null);
  const close = useCallback(() => setOpen(false), []);
  useEffect(() => { setOpen(false); }, [sessionId]);

  const bindTrigger = useCallback((element) => {
    trigger.current = element;
    const glyph = element?.querySelector('[data-session-panel-toggle] use[href="#dsw-icon-flat-list-outline-regular"]');
    const medium = glyph?.ownerDocument.getElementById('dsw-icon-flat-list-outline-medium');
    if (medium) glyph.setAttribute('href', `#${medium.id}`);
  }, []);

  // 5 px under the toggle button, aligned to its right edge and clamped inside the viewport.
  useLayoutEffect(() => {
    if (!open) return undefined;
    const place = () => {
      const box = trigger.current?.getBoundingClientRect();
      const element = surface.current;
      if (!box || !element) return;
      const width = Math.min(360, window.innerWidth - 24);
      const top = Math.max(12, box.bottom + 5);
      const maxHeight = Math.max(160, Math.min(480, window.innerHeight - top - 12));
      element.style.width = `${width}px`;
      element.style.left = `${Math.max(12, Math.min(box.right - width, window.innerWidth - width - 12))}px`;
      element.style.top = `${top}px`;
      element.style.setProperty('--dudu-panel-max-height', `${maxHeight}px`);
    };
    place();
    window.addEventListener('resize', place);
    return () => window.removeEventListener('resize', place);
  }, [open]);

  useEffect(() => {
    if (!open) return undefined;
    const away = (event) => {
      const target = event.target;
      if (surface.current?.contains(target) || trigger.current?.contains(target)) return;
      // Native row menus and hover cards are portaled to document.body outside this popover.
      if (target instanceof Element && target.closest('[data-context-menu], [data-session-panel-details]')) return;
      close();
    };
    const key = (event) => {
      if (event.key !== 'Escape' || event.isComposing || document.querySelector('[data-context-menu]')) return;
      event.stopPropagation();
      close();
      trigger.current?.querySelector('button')?.focus({ preventScroll: true });
    };
    document.addEventListener('pointerdown', away, true);
    document.addEventListener('keydown', key, true);
    return () => {
      document.removeEventListener('pointerdown', away, true);
      document.removeEventListener('keydown', key, true);
    };
  }, [open, close]);

  // The popover supplies the panel's space without a backdrop or extra header. Keep DSH's activity/section subscriptions,
  // but never register a second dock probe or toggle the main conversation's persistent docking preference.
  const useVisibility = (select) => select({ pinned: open, overlay: null });
  return <>
    {renderSlot(PANEL_TOGGLE, { triggerRef: bindTrigger, useVisibility, useDockable: () => true, toggle: () => setOpen((value) => !value) })}
    {open && createPortal(
      <Scope floating>
        <div ref={surface} data-dudu-session-panel="" data-window-drag-exclude="" className="dudu-host-conversation dudu-session-panel-popover">
          {renderSlot(PANEL_BODY, {
            useVisibility, useProbes: () => true, createProbeRef: () => () => {}, // DSH 0.4 calls the ref itself
            closeOverlay: () => { close(); onNavigate?.(); },
          })}
        </div>
      </Scope>,
      document.body,
    )}
  </>;
}

function IssueHeaderAction({ kind, NativeAction, ...props }) {
  const root = useRef(null);
  const { t } = props;
  useEffect(() => {
    const marked = new Set();
    const sync = () => {
      if (!root.current?.querySelector('[aria-expanded="true"]')) return;
      const panel = kind === 'agent-team' ? document.querySelector('[data-team-panel]')
        : kind === 'subagent-catalog'
          ? document.querySelector('[data-subagent-panel]')
            ?? [...document.querySelectorAll('[role="tree"][aria-label]')].find((node) => node.getAttribute('aria-label') === t('tree.aria'))?.parentElement
          : [...document.querySelectorAll('ul[aria-label]')].find((node) => node.getAttribute('aria-label') === t('list.aria'))?.parentElement;
      if (panel && !marked.has(panel)) {
        // These host portals normally sit at z=100. Only the instance opened by this modal sits above its shade.
        panel.setAttribute('data-dudu-session-overlay', '');
        marked.add(panel);
      }
    };
    const observer = new MutationObserver(sync);
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['aria-expanded'] });
    sync();
    return () => { observer.disconnect(); for (const panel of marked) panel.removeAttribute('data-dudu-session-overlay'); };
  }, [kind, t]);
  return <div ref={root} className="shrink-0" data-dudu-session-header-action={kind}><NativeAction {...props} /></div>;
}
