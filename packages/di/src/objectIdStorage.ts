export class ObjectIdStorage {
  private readonly ids = new Map<object, string>;

  private readonly reverseIds = new Map<string, object>;

  private count = 0;

  getObjectId(obj: object, preferredId: string): string {
    const alreadyAdded = this.getById(preferredId);

    if (alreadyAdded) {
      if (obj === alreadyAdded) {
        return preferredId;
      } else {
        return this.addToStorage(this.makeUniq(preferredId), obj);
      }
    } else {
      return this.addToStorage(preferredId, obj);
    }
  }

  private getById(id: string): object | undefined {
    return this.reverseIds.get(id);
  }

  private generateIndex(): string {
    return `${this.count++}`;
  }

  private makeUniq(id: string): string {
    return `${id}_${this.generateIndex()}`;
  }

  private addToStorage(id: string, obj: object): string {
    this.ids.set(obj, id);
    this.reverseIds.set(id, obj);

    return id;
  }
}
