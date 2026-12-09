/**
 * 候选事务的按需复制集合（docs/specs/projection-candidate-copy-on-write.md）。
 *
 * applyEventAtomically 的候选投影与已发布投影共享 side 表；候选第一次写某张表
 * 时才把整表复制为自有副本（ensureOwn），读路径永远走 own ?? base。这让
 * cloneProjection 从 O(总状态) 降到 O(字段数)，拒绝路径丢弃候选即零污染。
 *
 * 约定：base 在候选生命周期内只读；所有表条目值都是**整值替换**（值对象不
 * 原地改写）。get→原地改值的位点会把改动直接打进已发布投影的值对象，绕过
 * 首写复制——新增字段或改值路径时必须保持整值替换约定。
 */

export class CowMap<K, V> implements Map<K, V> {
  private own: Map<K, V> | null = null;

  /** 诊断计数：首写复制次数与复制条目数（阶段 8 基准报告取数）。 */
  static readonly diagnostics = { ensureOwnCount: 0, copiedEntries: 0 };

  constructor(private readonly base: Map<K, V>) {}

  private ensureOwn(): Map<K, V> {
    if (this.own) return this.own;
    CowMap.diagnostics.ensureOwnCount += 1;
    this.own = new Map(this.base);
    CowMap.diagnostics.copiedEntries += this.base.size;
    return this.own;
  }

  /** 采纳时物化为原生集合：自有副本存在取副本，否则直接复用共享表。 */
  materialize(): Map<K, V> {
    return this.own ?? this.base;
  }

  get size(): number {
    return (this.own ?? this.base).size;
  }

  get(key: K): V | undefined {
    return (this.own ?? this.base).get(key);
  }

  has(key: K): boolean {
    return (this.own ?? this.base).has(key);
  }

  set(key: K, value: V): this {
    this.ensureOwn().set(key, value);
    return this;
  }

  delete(key: K): boolean {
    // 与 Map 语义一致：删除不存在的键不产生自有副本。
    if (!this.own && !this.base.has(key)) return false;
    return this.ensureOwn().delete(key);
  }

  clear(): void {
    this.ensureOwn().clear();
  }

  forEach(callbackfn: (value: V, key: K, map: Map<K, V>) => void, thisArg?: unknown): void {
    (this.own ?? this.base).forEach(callbackfn, thisArg);
  }

  entries() {
    return (this.own ?? this.base).entries();
  }

  keys() {
    return (this.own ?? this.base).keys();
  }

  values() {
    return (this.own ?? this.base).values();
  }

  [Symbol.iterator]() {
    return (this.own ?? this.base)[Symbol.iterator]();
  }

  get [Symbol.toStringTag](): string {
    return "Map";
  }
}

export class CowSet<T> implements Set<T> {
  private own: Set<T> | null = null;

  constructor(private readonly base: ReadonlySet<T>) {}

  private get current(): ReadonlySet<T> {
    return this.own ?? this.base;
  }

  private ensureOwn(): Set<T> {
    if (this.own) return this.own;
    CowMap.diagnostics.ensureOwnCount += 1;
    CowMap.diagnostics.copiedEntries += this.base.size;
    this.own = new Set(this.base);
    return this.own;
  }

  /** 采纳时物化为原生集合。base 与投影字段同源：声明为 Set 的字段实际持有
   * Set，readonly 字段（editableEntityIds）按只读使用，收窄不引入可变性。 */
  materialize(): Set<T> {
    return this.own ?? (this.base as Set<T>);
  }

  get size(): number {
    return (this.own ?? this.base).size;
  }

  has(value: T): boolean {
    return (this.own ?? this.base).has(value);
  }

  add(value: T): this {
    // 与 Set 语义一致：添加已存在的值不产生自有副本。
    if (!this.own && this.base.has(value)) return this;
    this.ensureOwn().add(value);
    return this;
  }

  delete(value: T): boolean {
    if (!this.own && !this.base.has(value)) return false;
    return this.ensureOwn().delete(value);
  }

  clear(): void {
    this.ensureOwn().clear();
  }

  // ES2025 集合代数：纯读操作，直接走当前视图，不产生自有副本。
  union<U>(other: ReadonlySetLike<U>): Set<T | U> {
    return this.current.union(other);
  }

  intersection<U>(other: ReadonlySetLike<U>): Set<T & U> {
    return this.current.intersection(other);
  }

  difference<U>(other: ReadonlySetLike<U>): Set<T> {
    return this.current.difference(other);
  }

  symmetricDifference<U>(other: ReadonlySetLike<U>): Set<T | U> {
    return this.current.symmetricDifference(other);
  }

  isSubsetOf<U>(other: ReadonlySetLike<U>): boolean {
    return this.current.isSubsetOf(other);
  }

  isSupersetOf<U>(other: ReadonlySetLike<U>): boolean {
    return this.current.isSupersetOf(other);
  }

  isDisjointFrom<U>(other: ReadonlySetLike<U>): boolean {
    return this.current.isDisjointFrom(other);
  }

  forEach(callbackfn: (value: T, value2: T, set: Set<T>) => void, thisArg?: unknown): void {
    const view = this.own ?? (this.base as Set<T>);
    view.forEach(callbackfn, thisArg);
  }

  entries() {
    return (this.own ?? this.base).entries();
  }

  keys() {
    return (this.own ?? this.base).keys();
  }

  values() {
    return (this.own ?? this.base).values();
  }

  [Symbol.iterator]() {
    return (this.own ?? this.base)[Symbol.iterator]();
  }

  get [Symbol.toStringTag](): string {
    return "Set";
  }
}

/** 采纳候选时把集合字段物化为原生集合；原生集合原样返回。 */
export function materializeCollection<T>(collection: T): T {
  const cow = collection as { materialize?: () => T };
  return typeof cow.materialize === "function" ? cow.materialize() : collection;
}
