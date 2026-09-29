import { defineComponentModule } from '@mosetta/react';
import { useComponent, useSettings } from '@mosetta/react';
import icon from './icon.svg';
import './hello.styles.css';

interface IHelloSettings {
  readonly greeting?: string;
}

export default defineComponentModule<IHelloSettings>({
  Component() {
    const { reference } = useComponent();
    const { greeting } = useSettings<IHelloSettings>();

    return (
      <div className="hello-box"
           style={{ fontFamily: 'system-ui, sans-serif' }}>
        <h1>
          <img src={icon}
               width={32}
               height={32}
               alt=""
               style={{ verticalAlign: 'middle' }} /> Hello from mosetta
        </h1>
        <p>
          Rendered module: {reference.namespace}/{reference.name}@{reference.version}
        </p>
        {greeting ? <p data-node-setting="greeting">{greeting}</p> : null}
      </div>
    );
  },
  defaultSettings() {
    return { greeting: 'hello-default' };
  },
});
