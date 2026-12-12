import { Fragment, useEffect, useRef, useState } from 'react';
import { Check } from 'lucide-react';
import { Button } from '../components/button.jsx';
import { Command, CommandGroup, CommandInput, CommandItem, CommandList, CommandSeparator } from '../components/command.jsx';
import { Popover, PopoverAnchor, PopoverContent } from '../components/popover.jsx';
import { cn } from '../lib/cn.js';
import { T } from '../strings.js';
import { FILTER_FIELDS, FILTER_GROUPS, FILTER_ROWS } from './filters.jsx';
import { Triangle } from './icons.jsx';

const ISSUES = { fields: FILTER_FIELDS, rows: FILTER_ROWS, groups: FILTER_GROUPS, first: 'status' };

export function CheckBox({ on }) {
  return on
    ? <span className="flex size-4 shrink-0 items-center justify-center rounded-[4px] border border-primary bg-primary text-primary-foreground shadow-xs"><Check className="size-3.5" aria-hidden="true" /></span>
    : <span className="size-4 shrink-0 rounded-[4px] border border-input shadow-xs dark:bg-input/30" />;
}

function Options({ fieldKey, options, filter, onToggle }) {
  return options.map((option) => {
    const on = (filter[fieldKey] ?? []).includes(option.value);
    return (
      <CommandItem key={String(option.value)} value={`${fieldKey}:${option.label}`} onSelect={() => onToggle(fieldKey, option.value)} data-checked={on}>
        <CheckBox on={on} />
        {option.icon}
        <span className="truncate">{option.label}</span>
        {option.count != null && <span className="ml-auto text-muted-foreground">{option.count}</span>}
      </CommandItem>
    );
  });
}

/**
 * The second list: the options of the highlighted row, each with a checkbox and a count; ticking filters the list at once. A row
 * that holds several fields (Dates) lists each under its own heading.
 */
function FilterOptions({ row, sections, fields, filter, onToggle, inputRef, onBack }) {
  return (
    <Command onKeyDown={(event) => { if (event.key === 'ArrowLeft' && !event.target.value) { event.preventDefault(); onBack(); } }}>
      <CommandInput ref={inputRef} placeholder={T.filterOptions} aria-label={row.name} />
      <CommandSeparator />
      <CommandList>
        {sections.length === 1
          ? <Options fieldKey={sections[0].key} options={sections[0].options} filter={filter} onToggle={onToggle} />
          : sections.map((section) => (
            <CommandGroup key={section.key} heading={fields[section.key].name}>
              <Options fieldKey={section.key} options={section.options} filter={filter} onToggle={onToggle} />
            </CommandGroup>
          ))}
      </CommandList>
    </Command>
  );
}

/**
 * The filter menu: the fields (each opens its options in a second menu beside it),
 * and the options with checkboxes and counts. The field that is highlighted, by pointer or by the arrow keys, is the one whose
 * options are showing. `anchor` is the button that opened it ({ element, align }). `schema` is what the filter holds ({ fields, rows, groups, first });
 * the Collector widget brings its own.
 */
export function FilterMenu({ open, anchor, onOpenChange, filter, counts, facets, onToggle, onReset, canReset, schema = ISSUES }) {
  const [hot, setHot] = useState(schema.first);
  const rows = useRef({});
  const row = schema.rows[hot];
  // The second menu is placed beside the highlighted row, which only exists once the first menu has mounted: render once more
  // after that, so the anchor is read from the row and not from nothing. One frame later, because the content of a popover is
  // put in the page after the render that opens it (an effect right after that render can still find no row).
  const [, remeasure] = useState(0);
  useEffect(() => {
    if (!open) return undefined;
    const frame = requestAnimationFrame(() => remeasure((count) => count + 1));
    return () => cancelAnimationFrame(frame);
  }, [open]);
  const optionsAnchor = useRef(null);
  optionsAnchor.current = rows.current[hot] ?? null;
  const buttonAnchor = useRef(null);
  buttonAnchor.current = anchor?.element ?? null;
  const fieldMenu = useRef(null);
  const menu = useRef(null);
  const optionsMenu = useRef(null);
  const optionsInput = useRef(null);
  const tabbing = useRef(false);
  const rememberTab = (event) => {
    if (event.key !== 'Tab') return;
    tabbing.current = true;
    requestAnimationFrame(() => { tabbing.current = false; });
  };
  const keepFilterFocus = (event) => {
    const { target, relatedTarget } = event.detail.originalEvent;
    // A conversation that finishes loading may autofocus its native editor while the filters are in use.
    if (tabbing.current || !target?.closest?.('.dudu-host-conversation [contenteditable="true"]')
      || !(menu.current?.contains(relatedTarget) || optionsMenu.current?.contains(relatedTarget))) return;
    event.preventDefault();
    relatedTarget.focus({ preventScroll: true });
  };
  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverAnchor virtualRef={buttonAnchor} />
      <PopoverContent
        ref={menu}
        align={anchor?.align ?? 'end'} className="w-[232px]" aria-label={T.addFilter}
        onOpenAutoFocus={(event) => { event.preventDefault(); fieldMenu.current?.focus(); }}
        onCloseAutoFocus={(event) => { event.preventDefault(); anchor?.element?.focus(); }}
        onKeyDownCapture={rememberTab}
        onFocusOutside={keepFilterFocus}
      >
        <Command ref={fieldMenu} tabIndex={-1} className="outline-hidden" shouldFilter={false} value={hot} onValueChange={setHot}
          onKeyDown={(event) => { if (event.key === 'ArrowRight') { event.preventDefault(); optionsInput.current?.focus(); } }}>
          <CommandList>
            {schema.groups.map((group, index) => (
              <Fragment key={index}>
                {index > 0 && <CommandSeparator />}
                {group.map((key) => (
                  <CommandItem key={key} value={key} keywords={[schema.rows[key].name]} ref={(element) => { rows.current[key] = element; }}>
                    {schema.rows[key].rowIcon}
                    <span>{schema.rows[key].name}</span>
                    <Triangle direction="right" className={cn('ml-auto size-2 text-muted-foreground')} />
                  </CommandItem>
                ))}
              </Fragment>
            ))}
          </CommandList>
        </Command>
        {onReset && (
          <>
            <div className="-mx-1.5 my-1.5 border-t" role="separator" />
            <div className="flex h-9 items-center justify-end px-2">
              <Button variant="ghost" size="sm" onClick={onReset} disabled={!canReset}>{T.display.reset}</Button>
            </div>
          </>
        )}
        {open && row && (
          <Popover open onOpenChange={(next) => { if (!next) onOpenChange(false); }}>
            <PopoverAnchor virtualRef={optionsAnchor} />
            <PopoverContent
              ref={optionsMenu}
              side="left" align="start" alignOffset={-8} sideOffset={8} className="w-[232px]" aria-label={row.name}
              onOpenAutoFocus={(event) => event.preventDefault()}
              onFocusOutside={(event) => event.preventDefault()}
              onPointerDownOutside={(event) => { if (menu.current?.contains(event.target)) event.preventDefault(); }}
            >
              <FilterOptions
                row={row} fields={schema.fields} filter={filter} inputRef={optionsInput} onToggle={onToggle} onBack={() => fieldMenu.current?.focus()}
                sections={row.fields.map((key) => ({ key, options: schema.fields[key].options({ counts, facets }) }))}
              />
            </PopoverContent>
          </Popover>
        )}
      </PopoverContent>
    </Popover>
  );
}
