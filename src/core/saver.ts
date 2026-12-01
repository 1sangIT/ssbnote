export type SaveState = 'saved' | 'saving' | 'failed';

/** 변경된 항목을 모아 저장한다. 실패한 항목은 보관하고 재시도하며, 모두 커밋되기 전에는 saved를 보고하지 않는다. */
export class Saver<T extends { id: string }> {
  private dirty = new Map<string, T>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private running: Promise<boolean> | undefined;
  state: SaveState = 'saved';
  lastError: unknown;
  constructor(
    private write: (item: T) => Promise<void>,
    private onState: (s: SaveState, error?: unknown) => void = () => {},
    private delay = 400,
    private retryDelay = 5000,
  ) {}
  get pending() { return this.dirty.size > 0 || !!this.running; }
  mark(item: T): void {
    this.dirty.set(item.id, item);
    this.set('saving');
    this.schedule(this.delay);
  }
  private schedule(ms: number) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.flush(), ms);
  }
  private set(s: SaveState) { this.state = s; this.onState(s, this.lastError); }
  flush(): Promise<boolean> {
    clearTimeout(this.timer);
    if (this.running) return this.running.then((ok) => (ok ? this.flush() : false));
    if (!this.dirty.size) return Promise.resolve(true);
    const batch = [...this.dirty.values()];
    this.dirty.clear();
    this.set('saving');
    this.running = (async () => {
      let ok = true;
      for (const item of batch) {
        try { await this.write(item); }
        catch (e) {
          ok = false;
          this.lastError = e;
          if (!this.dirty.has(item.id)) this.dirty.set(item.id, item);
        }
      }
      this.running = undefined;
      if (!ok) { this.set('failed'); this.schedule(this.retryDelay); }
      else if (this.dirty.size) this.schedule(this.delay);
      else { this.lastError = undefined; this.set('saved'); }
      return ok;
    })();
    return this.running;
  }
}
