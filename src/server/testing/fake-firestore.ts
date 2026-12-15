// WalletQuantso — Firestore de mentira, em memória, só para testes.
//
// Imita o pedaço do Admin SDK que o servidor usa (coleções, documentos,
// consultas por igualdade, lotes e transações), para testar as conversas do
// robô do Telegram de ponta a ponta sem tocar em banco nenhum. Como o
// Firestore de verdade, recusa campos `undefined` — o tipo de erro que só
// apareceria em produção.

type Data = Record<string, unknown>;

function assertNoUndefined(value: unknown, path: string): void {
  if (value === undefined) throw new Error(`Firestore: valor undefined em "${path}"`);
  if (Array.isArray(value)) value.forEach((v, i) => assertNoUndefined(v, `${path}[${i}]`));
  else if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) assertNoUndefined(v, `${path}.${k}`);
  }
}

const clone = <T>(v: T): T => structuredClone(v);

export class FakeDocSnap {
  constructor(
    public readonly ref: FakeDocRef,
    private readonly value: Data | undefined,
  ) {}
  get id(): string {
    return this.ref.id;
  }
  get exists(): boolean {
    return this.value !== undefined;
  }
  data(): Data | undefined {
    return this.value === undefined ? undefined : clone(this.value);
  }
}

export class FakeDocRef {
  constructor(
    private readonly db: FakeFirestore,
    public readonly collectionName: string,
    public readonly id: string,
  ) {}
  private get store(): Map<string, Data> {
    return this.db.store(this.collectionName);
  }
  async get(): Promise<FakeDocSnap> {
    this.db.reads++;
    return new FakeDocSnap(this, this.store.get(this.id));
  }
  async set(data: Data, opts?: { merge?: boolean }): Promise<void> {
    this.db.applySet(this, data, opts);
  }
  async create(data: Data): Promise<void> {
    this.db.applyCreate(this, data);
  }
  async update(patch: Data): Promise<void> {
    this.db.applyUpdate(this, patch);
  }
  async delete(): Promise<void> {
    this.db.applyDelete(this);
  }
}

type Filter = { field: string; op: "==" | "<"; value: unknown };

export class FakeQuery {
  constructor(
    protected readonly db: FakeFirestore,
    public readonly collectionName: string,
    private readonly filters: Filter[] = [],
    private readonly max: number | null = null,
  ) {}
  where(field: string, op: "==" | "<", value: unknown): FakeQuery {
    return new FakeQuery(this.db, this.collectionName, [...this.filters, { field, op, value }], this.max);
  }
  limit(n: number): FakeQuery {
    return new FakeQuery(this.db, this.collectionName, this.filters, n);
  }
  async get(): Promise<{ docs: FakeDocSnap[]; empty: boolean; size: number }> {
    let docs: FakeDocSnap[] = [];
    for (const [id, value] of this.db.store(this.collectionName)) {
      const ok = this.filters.every((f) => {
        const v = value[f.field];
        return f.op === "==" ? v === f.value : typeof v === "number" && v < (f.value as number);
      });
      if (ok) docs.push(new FakeDocSnap(new FakeDocRef(this.db, this.collectionName, id), value));
    }
    if (this.max != null) docs = docs.slice(0, this.max);
    this.db.reads += docs.length;
    return { docs, empty: docs.length === 0, size: docs.length };
  }
}

export class FakeCollection extends FakeQuery {
  doc(id?: string): FakeDocRef {
    return new FakeDocRef(this.db, this.collectionName, id ?? this.db.nextId());
  }
  async add(data: Data): Promise<FakeDocRef> {
    const ref = this.doc();
    await ref.set(data);
    return ref;
  }
}

type Write = () => void;

class FakeWriter {
  protected writes: Write[] = [];
  constructor(protected readonly db: FakeFirestore) {}
  set(ref: FakeDocRef, data: Data, opts?: { merge?: boolean }): this {
    assertNoUndefined(data, ref.collectionName);
    this.writes.push(() => this.db.applySet(ref, data, opts));
    return this;
  }
  create(ref: FakeDocRef, data: Data): this {
    assertNoUndefined(data, ref.collectionName);
    this.writes.push(() => this.db.applyCreate(ref, data));
    return this;
  }
  update(ref: FakeDocRef, patch: Data): this {
    assertNoUndefined(patch, ref.collectionName);
    this.writes.push(() => this.db.applyUpdate(ref, patch));
    return this;
  }
  delete(ref: FakeDocRef): this {
    this.writes.push(() => this.db.applyDelete(ref));
    return this;
  }
  /** Tudo ou nada: se uma escrita falhar, o banco volta ao que era. */
  flush(): void {
    const backup = this.db.snapshot();
    try {
      for (const w of this.writes) w();
    } catch (err) {
      this.db.restore(backup);
      throw err;
    }
  }
}

class FakeBatch extends FakeWriter {
  async commit(): Promise<void> {
    this.flush();
  }
}

class FakeTransaction extends FakeWriter {
  async get(ref: FakeDocRef): Promise<FakeDocSnap> {
    return ref.get();
  }
}

export class FakeFirestore {
  private collections = new Map<string, Map<string, Data>>();
  private counter = 0;
  /** Documentos lidos (para medir o custo de uma conversa). */
  reads = 0;

  nextId(): string {
    this.counter++;
    return `id${String(this.counter).padStart(17, "0")}`;
  }
  store(name: string): Map<string, Data> {
    let c = this.collections.get(name);
    if (!c) {
      c = new Map();
      this.collections.set(name, c);
    }
    return c;
  }
  collection(name: string): FakeCollection {
    return new FakeCollection(this, name);
  }
  batch(): FakeBatch {
    return new FakeBatch(this);
  }
  async runTransaction<T>(fn: (t: FakeTransaction) => Promise<T>): Promise<T> {
    const t = new FakeTransaction(this);
    const result = await fn(t);
    t.flush();
    return result;
  }
  async getAll(...refs: FakeDocRef[]): Promise<FakeDocSnap[]> {
    return Promise.all(refs.map((r) => r.get()));
  }

  applySet(ref: FakeDocRef, data: Data, opts?: { merge?: boolean }): void {
    assertNoUndefined(data, ref.collectionName);
    const store = this.store(ref.collectionName);
    store.set(ref.id, opts?.merge ? { ...(store.get(ref.id) ?? {}), ...clone(data) } : clone(data));
  }
  applyCreate(ref: FakeDocRef, data: Data): void {
    if (this.store(ref.collectionName).has(ref.id)) throw new Error("6 ALREADY_EXISTS: documento já existe");
    this.applySet(ref, data);
  }
  applyUpdate(ref: FakeDocRef, patch: Data): void {
    assertNoUndefined(patch, ref.collectionName);
    const store = this.store(ref.collectionName);
    const current = store.get(ref.id);
    if (!current) throw new Error(`5 NOT_FOUND: ${ref.collectionName}/${ref.id}`);
    store.set(ref.id, { ...current, ...clone(patch) });
  }
  applyDelete(ref: FakeDocRef): void {
    this.store(ref.collectionName).delete(ref.id);
  }

  snapshot(): Map<string, Map<string, Data>> {
    return new Map([...this.collections].map(([k, v]) => [k, new Map([...v].map(([id, d]) => [id, clone(d)]))]));
  }
  restore(backup: Map<string, Map<string, Data>>): void {
    this.collections = backup;
  }

  // ── Atalhos para os testes ───────────────────────────────────────────────
  seed(name: string, id: string, data: Data): void {
    this.store(name).set(id, clone(data));
  }
  all<T = Data>(name: string): Array<T & { id: string }> {
    return [...this.store(name)].map(([id, d]) => ({ ...(clone(d) as T), id }));
  }
  get<T = Data>(name: string, id: string): T | undefined {
    const d = this.store(name).get(id);
    return d ? (clone(d) as T) : undefined;
  }
}
