// Probe for uiLibrary.mjs: renders @mosetta/ui primitives (imported by RELATIVE path — the library
// is not symlinked into the cli; consumers get it via their own node_modules in stage 3).
import { createRoot } from 'react-dom/client';
import {
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  ClassNames,
  Heading,
  Input,
  Text,
} from '../../../ui/src/ui';

export function mount(host: HTMLElement): void {
  const root = createRoot(host);
  root.render(
    <div className={ClassNames.join('dui-root')}>
      <Card data-id="card">
        <CardHeader>
          <CardTitle data-id="title">Palette</CardTitle>
        </CardHeader>
        <CardContent>
          <Heading level={3}
                   data-id="heading">Components</Heading>
          <Text tone="muted"
                data-id="text">pick one</Text>
          <Input data-id="input"
                 placeholder="search" />
          <Button data-id="btn-default">Insert</Button>
          <Button variant="destructive"
                  size="sm"
                  data-id="btn-destructive">Delete</Button>
          <Button variant="outline"
                  className="extra-class"
                  data-id="btn-outline">Cancel</Button>
        </CardContent>
      </Card>
    </div>,
  );
}
