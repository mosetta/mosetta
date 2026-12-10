// Home offers a summary; whole-role assignments and definitions each have their own page.
import type { ReactElement } from 'react';
import { Link } from '@mosetta/react';
import { useMembers, useMembersAddress } from './membersState';

export function PeopleCard(): ReactElement {
  const { data, problem } = useMembers();
  const href = useMembersAddress();
  return <div className="workbench__home-fact workbench__home-people"
              data-test-id="workbench-home-people">
    <span className="workbench__home-fact-label">People and roles</span>
    {problem ? <p className="wb-problem"
                  role="alert">{problem}</p> : data ? <p>{data.people.length} people&nbsp;· {data.roles.length} roles</p> : <p>Loading access…</p>}
    <Link className="workbench__home-resource-action"
          href={href('people')}>People</Link>
    <Link className="workbench__home-resource-action"
          href={href('roles')}>Roles</Link>
  </div>;
}
