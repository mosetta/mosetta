import { useRef, useState } from 'react';
import type { FormEvent, ReactElement } from 'react';
import { Composer } from '@mosetta/ui';
import type { IComposerHandle, IComposerLabels } from '@mosetta/ui';
import { InterviewEngine, REPOSITORIES_SHOWN, useTranscribe } from './interview';
import type { IQuestion, IRepository } from './interview';
import type { TLang, TText } from './startText';

/** Reads a query parameter passed from the landing page (`from`, `wish`, `preset`). */
export function cameWith(name: string): string {
  try {
    return new URLSearchParams(window.location.search).get(name) ?? '';
  } catch {
    // safe: SSR and restricted location contexts have no query string
    return '';
  }
}

export function composerLabels(text: TText): Partial<IComposerLabels> {
  return {
    say: text.say,
    listening: text.listening,
    writing: text.writing,
    stop: text.micStop,
    dictate: text.micStart,
    noMic: text.noMic,
    micMissing: () => text.noMic,
    notWritten: text.notWritten,
    stopped: text.notWritten,
  };
}

function QuestionOptions({ question, picked, onSelect }: {
  question: IQuestion;
  picked: readonly string[];
  onSelect: (option: string, index: number) => void;
}): ReactElement | null {
  if (!question.options.length) return null;
  return (
    <div className="iv-options">
      {question.options.map((option, index) => {
        const on = picked.includes(option);
        return (
          <button key={option}
                  type="button"
                  className={`iv-option${on ? ' iv-option--on' : ''}`}
                  data-test-id="interview-option"
                  aria-pressed={question.multi ? on : undefined}
                  onClick={() => onSelect(option, index)}>{option}</button>
        );
      })}
    </div>
  );
}

function QuestionOwnForm({ question, text, own, pickedCount, onChange, onSubmit }: {
  question: IQuestion;
  text: TText;
  own: string;
  pickedCount: number;
  onChange: (value: string) => void;
  onSubmit: (event: FormEvent) => void;
}): ReactElement | null {
  if (!question.address && !question.other && !question.multi) return null;
  const placeholder = question.address
    ? 'https://your-site.com'
    : question.id === 'language'
      ? text.ownLanguage
      : text.ownWords;
  const showSubmit = Boolean(question.address || own.trim() || pickedCount > 0);
  return (
    <form className="iv-own"
          onSubmit={onSubmit}>
      {question.address || question.other ? (
        <input className="iv-own__field"
               data-test-id={question.address ? 'interview-address' : 'interview-own'}
               type="text"
               inputMode={question.address ? 'url' : 'text'}
               autoComplete={question.address ? 'url' : 'off'}
               spellCheck={!question.address}
               autoFocus={question.address}
               placeholder={placeholder}
               value={own}
               onChange={(e) => onChange(e.target.value)} />
      ) : null}
      {showSubmit ? (
        <button className="cab-button cab-button--primary"
                data-test-id="interview-next"
                type="submit"
                disabled={question.address ? !own.trim() : false}>{text.next}</button>
      ) : null}
    </form>
  );
}

/** One interview question with selectable options, optional GitHub connect button, and free-text/URL input. */
export function QuestionStep({ question, text, onAnswer, onConnect }: {
  question: IQuestion;
  text: TText;
  onAnswer: (answer: string, option: number | null) => void;
  onConnect?: () => void;
}): ReactElement {
  const [picked, setPicked] = useState<readonly string[]>([]);
  const [own, setOwn] = useState(() => (question.address ? cameWith('from') : ''));

  const handleSelect = (option: string, index: number): void => {
    if (!question.multi) {
      onAnswer(option, index);
      return;
    }
    setPicked(picked.includes(option) ? picked.filter((p) => p !== option) : [...picked, option]);
  };

  const submitOwn = (event: FormEvent): void => {
    event.preventDefault();
    const words = own.trim();
    if (question.address) {
      if (words) onAnswer(words, null);
      return;
    }
    const all = [...picked, ...(words ? [words] : [])];
    if (all.length) onAnswer(all.join('; '), null);
  };

  return (
    <div className="iv-question"
         data-test-id="interview-question"
         data-question={question.id}>
      <h2 className={`iv-question__title${question.question.length > 80 ? ' iv-question__title--long' : ''}`}>{question.question}</h2>
      {question.hint ? <p className="iv-question__hint">{question.hint}</p> : null}
      {question.connect === 'github' && onConnect ? (
        <button type="button"
                className="cab-button cab-button--primary iv-connect"
                data-test-id="interview-connect-github"
                onClick={onConnect}>
          <svg viewBox="0 0 16 16"
               aria-hidden="true">
            <path fill="currentColor"
                  d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38v-1.33c-2.23.48-2.7-1.07-2.7-1.07-.36-.92-.89-1.17-.89-1.17-.73-.5.06-.49.06-.49.8.06 1.23.83 1.23.83.71 1.22 1.87.87 2.33.66.07-.52.28-.87.5-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82a7.6 7.6 0 0 1 4 0c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48v2.2c0 .21.15.46.55.38A8 8 0 0 0 16 8c0-4.42-3.58-8-8-8Z" />
          </svg>
          {text.connectGithub}
        </button>
      ) : null}
      <QuestionOptions question={question}
                       picked={picked}
                       onSelect={handleSelect} />
      <QuestionOwnForm question={question}
                       text={text}
                       own={own}
                       pickedCount={picked.length}
                       onChange={setOwn}
                       onSubmit={submitOwn} />
    </div>
  );
}

/** Ranked picker for selecting a GitHub repository holding the site's existing code. */
export function RepositoryPicker({ id, repositories, address, lang, text, install, onPick, onRefresh, onAdd }: {
  id: string;
  repositories: readonly IRepository[] | null;
  address: string | null;
  lang: TLang;
  text: TText;
  install: string | null;
  onPick: (repository: IRepository | null, answer: string) => void;
  onRefresh: () => void;
  onAdd: () => void;
}): ReactElement {
  const words = InterviewEngine.repositoryWords(lang);
  const [find, setFind] = useState('');
  const sought = find.trim().toLowerCase();
  const shown = InterviewEngine.rankRepositories(repositories ?? [], address)
    .filter((r) => r.fullName.toLowerCase().includes(sought))
    .slice(0, REPOSITORIES_SHOWN);
  return (
    <div className="iv-question"
         data-test-id="interview-question"
         data-question={id}>
      <h2 className="iv-question__title">{words.question}</h2>
      <p className="iv-question__hint">{words.hint}</p>
      {repositories === null ? (
        <div className="iv-question iv-question--thinking">
          <span className="iv-spinner" />
          <p>{text.readingRepositories}</p>
        </div>
      ) : (
        <>
          {repositories.length > REPOSITORIES_SHOWN ? (
            <input className="iv-own__field iv-find"
                   data-test-id="interview-repository-find"
                   type="search"
                   autoFocus
                   placeholder={words.find}
                   value={find}
                   onChange={(e) => setFind(e.target.value)} />
          ) : null}
          <div className="iv-options">
            {shown.map((repository) => (
              <button key={repository.fullName}
                      type="button"
                      className="iv-option iv-repo"
                      data-test-id="interview-repository"
                      onClick={() => onPick(repository, repository.fullName)}>
                <span>{repository.fullName}</span>
                {repository.private ? <span className="iv-repo__private">{text.privateRepository}</span> : null}
              </button>
            ))}
            {sought && !shown.length ? <p className="iv-found__quiet">{words.nothing}</p> : null}
            <button type="button"
                    className="iv-option"
                    data-test-id="interview-repository-none"
                    onClick={() => onPick(null, words.none)}>{words.none}</button>
          </div>
          <p className="iv-more"
             data-test-id="interview-repository-more">
            {text.notListed}{' '}
            {install ? <a href={install}
                          onClick={(e) => {
                            e.preventDefault();
                            onAdd();
                          }}>{text.addOnGithub}</a> : null}
            {'\u00A0· '}
            <button type="button"
                    className="iv-more__refresh"
                    onClick={onRefresh}>{text.refreshList}</button>
          </p>
        </>
      )}
    </div>
  );
}

/** Free-form voice or text description of what the user wants for the site. */
export function WordsStep({ value, text, onChange, onDone }: {
  value: string;
  text: TText;
  onChange: (value: string) => void;
  onDone: () => void;
}): ReactElement {
  const composer = useRef<IComposerHandle>(null);
  const transcribe = useTranscribe();
  const [dictating, setDictating] = useState(false);
  return (
    <div className="iv-question"
         data-test-id="interview-words">
      <h2 className="iv-question__title">{text.wordsTitle}</h2>
      <p className="iv-question__hint">{text.wordsHint}</p>
      <Composer ref={composer}
                size="roomy"
                testId="interview-about"
                rows={6}
                maxLength={2000}
                placeholder={text.wordsPlaceholder}
                value={value}
                onChange={onChange}
                transcribe={transcribe}
                labels={composerLabels(text)}
                onDictating={setDictating} />
      <div className="iv-actions">
        <button className="cab-button cab-button--primary"
                data-test-id="interview-words-done"
                type="button"
                disabled={dictating}
                onClick={() => void composer.current?.finish().then(onDone)}>{value.trim() ? text.next : text.skip}</button>
      </div>
    </div>
  );
}
