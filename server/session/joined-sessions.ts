class JoinedSessions<Entry> extends Map<string, Entry> {
  readonly #maps: readonly ReadonlyMap<string, Entry>[];

  constructor(maps: readonly ReadonlyMap<string, Entry>[]) {
    super();
    this.#maps = maps;
  }

  override get size(): number { return this.#maps.reduce((total, sessions) => total + sessions.size, 0); }
  override has(id: string): boolean { return this.#maps.some((sessions) => sessions.has(id)); }
  override get(id: string): Entry | undefined { return this.#maps.find((sessions) => sessions.has(id))?.get(id); }
  override *entries(): MapIterator<[string, Entry]> { for (const sessions of this.#maps) yield* sessions.entries(); }
  override *keys(): MapIterator<string> { for (const [id] of this.entries()) yield id; }
  override *values(): MapIterator<Entry> { for (const [, session] of this.entries()) yield session; }
  override [Symbol.iterator](): MapIterator<[string, Entry]> { return this.entries(); }
  override forEach(visit: (session: Entry, id: string, all: Map<string, Entry>) => void): void { for (const [id, session] of this.entries()) visit(session, id, this); }
}

export { JoinedSessions };
