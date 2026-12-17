declare module 'dbus-native' {
  export interface DBusMessage {
    destination?: string;
    path: string;
    interface?: string;
    member: string;
    signature?: string;
    body?: unknown[];
  }

  export interface MessageBus {
    invoke(msg: DBusMessage, cb: (err: Error | null, result?: any) => void): void;
    connection: {end(): void; on(event: string, cb: (...args: any[]) => void): void};
  }

  export interface ClientOptions {
    busAddress: string;
    authMethods?: string[];
  }

  const dbus: {
    sessionBus(opts?: {busAddress?: string}): MessageBus;
    createClient(opts: ClientOptions): MessageBus;
  };
  export default dbus;
}
