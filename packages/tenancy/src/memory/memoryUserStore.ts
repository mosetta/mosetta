import { folded, limitOf, userIdOf } from '../model';
import type { IIdentity, IPerson, IUserRecord, IUserRef } from '../model';

interface IMemoryIdentityEntry {
  user: string;
  issuer: string;
  subject: string | null;
  login: string;
  seenAt: string | null;
}

export interface IMemoryUserStorePorts {
  readonly now: () => string;
  readonly newId: () => string;
  readonly people?: readonly IPerson[];
}

/** In-memory user records and exact external identity bindings. */
export class MemoryUserStore {
  private readonly users = new Map<string, IUserRecord>();

  /** Exact external identities; null subjects are unbound legacy records and never claimable by name. */
  private readonly identities: IMemoryIdentityEntry[] = [];

  constructor(private readonly ports: IMemoryUserStorePorts) {
    for (const person of ports.people ?? []) {
      const known: IPerson = { id: person.id, via: folded(person.via), login: folded(person.login) };
      this.users.set(known.id, { ...known, projectLimit: null, createdAt: this.ports.now() });
      this.identities.push({ user: known.id, issuer: known.via, subject: null, login: known.login, seenAt: null });
    }
  }

  get(userId: string): IUserRecord | undefined {
    return this.users.get(userId);
  }

  humanIdsFor(relevant: ReadonlySet<string>): string[] {
    return [...new Set(
      this.identities
        .filter((identity) => identity.subject !== null && relevant.has(identity.user))
        .map((identity) => identity.user),
    )];
  }

  signIn(identity: IIdentity): IUserRecord {
    const issuer = identity.issuer;
    const login = folded(identity.login);
    const at = this.ports.now();
    const held = this.identities.find((i) => i.issuer === issuer && i.subject === identity.subject)
      ?? this.newPerson(issuer, login, at);
    held.subject = identity.subject;
    held.login = login;
    held.seenAt = at;
    const user: IUserRecord = { ...this.users.get(held.user)!, via: issuer, login };
    this.users.set(user.id, user);
    return user;
  }

  personAt(issuer: string, login: string): IUserRecord {
    const at = folded(issuer);
    const name = folded(login);
    const held = this.identities
      .filter((i) => i.issuer === at && i.login === name)
      .sort((a, b) => (b.seenAt ?? '').localeCompare(a.seenAt ?? '') || a.user.localeCompare(b.user))[0]
      ?? this.newPerson(at, name, this.ports.now());
    return this.users.get(held.user)!;
  }

  user(user: IUserRef): IUserRecord | null {
    return this.users.get(user.id) ?? null;
  }

  setProjectLimit(user: IUserRef, limit: number): IUserRecord | null {
    const known = this.users.get(user.id);
    if (!known) return null;
    const updated: IUserRecord = { ...known, projectLimit: limitOf(limit) };
    this.users.set(known.id, updated);
    return updated;
  }

  /** A new person and an unbound identity; only an explicit subject may later identify them. */
  private newPerson(issuer: string, login: string, at: string): IMemoryIdentityEntry {
    const id = userIdOf(this.ports.newId());
    this.users.set(id, { id, via: issuer, login, projectLimit: null, createdAt: at });
    const identity: IMemoryIdentityEntry = { user: id, issuer, subject: null, login, seenAt: null };
    this.identities.push(identity);
    return identity;
  }
}
