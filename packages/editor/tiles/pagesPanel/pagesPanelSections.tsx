import type { ReactElement } from 'react';
import {
  API_SEGMENT,
  DISTRIBUTIONS_SEGMENT,
  DOMAINS_SEGMENT,
  PEOPLE_SEGMENT,
  ROLES_SEGMENT,
  SCOPES_SEGMENT,
  SECRETS_SEGMENT,
} from '../workbench/workbenchAddress';
import { DistributionsView } from '../content/distributions';
import { ApiView } from '../content/apiView';
import { ScopesView } from '../content/scopesView';
import { SecretsView } from '../content/secretsView';
import { DomainsView } from '../domains/domainsView';
import { PeopleView } from '../workbenchHome/peopleView';
import { RolesView } from '../workbenchHome/rolesView';

export const SPECIAL_VIEWS: Readonly<Record<string, () => ReactElement>> = {
  [DISTRIBUTIONS_SEGMENT]: () => <DistributionsView />,
  [API_SEGMENT]: () => <ApiView />,
  [SCOPES_SEGMENT]: () => <ScopesView />,
  [PEOPLE_SEGMENT]: () => <PeopleView />,
  [ROLES_SEGMENT]: () => <RolesView />,
  [SECRETS_SEGMENT]: () => <SecretsView />,
  [DOMAINS_SEGMENT]: () => <DomainsView />,
};
