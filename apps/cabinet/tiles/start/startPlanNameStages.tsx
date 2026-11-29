import { useRef, useState } from 'react';
import type { FormEvent, ReactElement } from 'react';
import { Composer } from '@mosetta/ui';
import type { IComposerHandle } from '@mosetta/ui';
import { useTranscribe } from './interview';
import type { IPlan } from './interview';
import type { TAsyncLoad } from './startFoundPanel';
import { composerLabels } from './startSteps';
import type { TText } from './startText';

/** Plan review and correction stage inside the onboarding card. */
export function PlanStage({ plan, text, correcting, onStartCorrecting, onRedraw, onAccept }: {
  plan: TAsyncLoad<IPlan>;
  text: TText;
  correcting: boolean;
  onStartCorrecting: () => void;
  onRedraw: (change: string) => Promise<void>;
  onAccept: () => void;
}): ReactElement {
  const transcribe = useTranscribe();
  const correctionBox = useRef<IComposerHandle>(null);
  const [correction, setCorrection] = useState('');
  const [dictatingChange, setDictatingChange] = useState(false);
  const loading = plan.state === 'idle' || plan.state === 'loading';

  const handleChangeClick = (): void => {
    if (!correcting) {
      onStartCorrecting();
      return;
    }
    void (correctionBox.current?.finish() ?? Promise.resolve(correction)).then((said) => {
      setCorrection('');
      return onRedraw(said.trim());
    });
  };

  return (
    <div className="iv-question iv-plan"
         data-test-id="interview-plan">
      <h2 className="iv-question__title">{text.planTitle}</h2>
      <p className="iv-question__hint">{text.planLead}</p>
      {loading ? (
        <div className="iv-question iv-question--thinking"
             data-test-id="interview-plan-drawing">
          <span className="iv-spinner" />
          <p>{text.planDrawing}</p>
        </div>
      ) : null}
      {plan.state === 'ready' && plan.value.summary ? <p className="pl-summary">{plan.value.summary}</p> : null}
      {plan.state === 'failed' ? <p className="iv-question__hint">{text.planFailed}</p> : null}
      {correcting ? (
        <>
          <Composer ref={correctionBox}
                    size="roomy"
                    testId="interview-plan-correction"
                    rows={3}
                    autoFocus
                    maxLength={1000}
                    placeholder={text.planChangePlaceholder}
                    value={correction}
                    onChange={setCorrection}
                    transcribe={transcribe}
                    labels={composerLabels(text)}
                    onDictating={setDictatingChange} />
          <p className="iv-question__hint">{text.planChangeHint}</p>
        </>
      ) : null}
      <div className="iv-actions">
        <button className="cab-button cab-button--primary"
                data-test-id="interview-plan-accept"
                type="button"
                disabled={loading}
                onClick={onAccept}>{plan.state === 'ready' ? text.planAccept : text.planSkip}</button>
        {plan.state === 'ready' ? (
          <button className="cab-button"
                  data-test-id="interview-plan-change"
                  type="button"
                  disabled={correcting && (dictatingChange || !correction.trim())}
                  onClick={handleChangeClick}>{correcting ? text.planRedraw : text.planChange}</button>
        ) : null}
      </div>
    </div>
  );
}

/** Final subdomain naming and site creation submission stage. */
export function NameStage({ projectsDomain, subdomain, address, busy, problem, text, onSubdomainChange, onSubmit }: {
  projectsDomain: string;
  subdomain: string;
  address: string | null;
  busy: boolean;
  problem: string | null;
  text: TText;
  onSubdomainChange: (value: string) => void;
  onSubmit: (event: FormEvent) => Promise<void>;
}): ReactElement {
  return (
    <form className="iv-question"
          data-test-id="interview-name"
          onSubmit={(event) => void onSubmit(event)}>
      <h2 className="iv-question__title">{text.nameTitle}</h2>
      <p className="iv-question__hint">{text.nameHint}</p>
      <div className="cab-new__address start-address">
        <input className="cab-new__input"
               data-test-id="start-subdomain"
               placeholder="my-site"
               autoComplete="off"
               spellCheck={false}
               autoFocus
               value={subdomain}
               disabled={busy}
               onChange={(e) => onSubdomainChange(e.target.value.toLowerCase())} />
        <span className="cab-new__domain">.{projectsDomain}</span>
      </div>
      {problem ? <p className="cab-new__problem"
                    role="alert">{problem}</p> : null}
      <div className="iv-actions">
        <button className="cab-button cab-button--primary iv-build"
                data-test-id="start-build"
                type="submit"
                disabled={busy || !subdomain.trim()}>{busy ? text.creating : address ? text.move : text.build}</button>
        <span className="iv-actions__note">{text.buildNote}</span>
      </div>
    </form>
  );
}
