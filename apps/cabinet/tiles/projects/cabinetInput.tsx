import type { CSSProperties, ReactElement } from 'react';
import { Input, type IInputProps } from '@mosetta/ui';
import '@mosetta/ui/input.css';

const CABINET_INPUT_STYLE = {
  '--dui-radius': '0.75rem',
  '--dui-input': 'var(--nc-border-strong)',
  '--dui-ring': 'var(--nc-focus-ring)',
  '--dui-muted-foreground': 'var(--nc-muted)',
  boxSizing: 'border-box',
  minWidth: 0,
  color: 'var(--nc-ink)',
  fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
} as CSSProperties;

/** Apply the Cabinet field tokens on the input so they also reach the dialog portal. */
export function CabinetInput(props: Omit<IInputProps, 'className' | 'style'>): ReactElement {
  return <Input {...props}
                className="dui-root"
                style={CABINET_INPUT_STYLE} />;
}
