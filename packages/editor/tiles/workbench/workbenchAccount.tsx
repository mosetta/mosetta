// Sidebar account menu and sign-out action for WorkbenchShell.
import { useEffect, useRef, useState } from 'react';
import type { ReactElement } from 'react';
import { Errors } from '@mosetta/core';
import { Mosaic, ThemeToggle, usePlatformTheme } from '@mosetta/ui';
import { EditorRequestError } from '../../src/errors';
import type { IProjectInfo } from './projectInfo';

export function SidebarAccount({ project, compact }: { project: IProjectInfo; compact: boolean }): ReactElement {
  const [signingOut, setSigningOut] = useState(false);
  const [signOutError, setSignOutError] = useState<string | null>(null);
  const accountMenu = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    const closeOutside = (event: PointerEvent): void => {
      const menu = accountMenu.current;
      if (menu?.open && !event.composedPath().includes(menu)) menu.open = false;
    };
    document.addEventListener('pointerdown', closeOutside);
    return () => document.removeEventListener('pointerdown', closeOutside);
  }, []);
  const signOutHere = async (): Promise<void> => {
    if (signingOut) return;
    setSigningOut(true);
    setSignOutError(null);
    try {
      const reply = await fetch('/__mosetta__/identity/logout', { method: 'POST', credentials: 'same-origin', redirect: 'follow' });
      const landed = new URL(reply.url);
      if (!reply.ok || landed.origin !== window.location.origin || landed.pathname !== '/__mosetta__/identity/signed-out') {
        throw new EditorRequestError('Sign out did not finish. Please try again.', reply.status);
      }
      window.location.assign(landed.toString());
    } catch (error) {
      setSignOutError(Errors.toError(error).message || 'Sign out did not finish. Please try again.');
    } finally {
      setSigningOut(false);
    }
  };
  const { theme, toggleTheme } = usePlatformTheme('dark');
  const signOut = Boolean(project.signedIn && project.authOrigin);
  const accountLogin = project.signedIn?.login ?? (project.described ? 'Not signed in' : 'Local workbench');
  const accountFace = (
    <>
      <Mosaic seed={project.signedIn?.login.toLowerCase() ?? 'mosetta'}
              size={28}
              className="workbench__account-mosaic" />
      <span className="workbench__account-login">{accountLogin}</span>
    </>
  );
  return (
    <div className="workbench__sidebar-footer">
      <div className="workbench__account"
           data-test-id="workbench-account">
        {project.signedIn && (project.accountUrl || signOut) ? (
          <details className="workbench__account-menu"
                   ref={accountMenu}
                   onBlur={(event) => {
                     if (!event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false;
                   }}
                   onKeyDown={(event) => {
                     if (event.key !== 'Escape' || !event.currentTarget.open) return;
                     event.stopPropagation();
                     event.currentTarget.open = false;
                     event.currentTarget.querySelector('summary')?.focus();
                   }}>
            <summary className="workbench__account-face workbench__account-trigger"
                     aria-label={`Account: ${accountLogin}`}>{accountFace}</summary>
            <div className="workbench__account-panel">
              {project.accountUrl ? <a className="workbench__account-action"
                                       href={project.accountUrl}>Sessions and keys</a> : null}
              {signOut ? <button type="button"
                                 className="workbench__account-action"
                                 aria-disabled={signingOut}
                                 onClick={() => void signOutHere()}>{signingOut ? 'Signing out…' : 'Sign out'}</button> : null}
              {signOutError ? <p className="workbench__account-error"
                                 role="alert">{signOutError}</p> : null}
            </div>
          </details>
        ) : (
          <div className="workbench__account-face"
               data-tooltip={compact ? accountLogin : undefined}>{accountFace}</div>
        )}
      </div>
      <ThemeToggle theme={theme}
                   onToggle={toggleTheme}
                   className="workbench__theme-toggle"
                   testId="workbench-theme-toggle" />
    </div>
  );
}
