/** A session title the daemon will not take is not offered again until the thread has another title (or the server restarts): the next title is the event that says a retry can succeed. */
export class RenameBackoff {
  private refused = new Map<string, string>();
  allowed(thread: string, title: string): boolean {
    return this.refused.get(thread) !== title;
  }
  failed(thread: string, title: string): void {
    this.refused.set(thread, title);
  }
  succeeded(thread: string): void {
    this.refused.delete(thread);
  }
}
