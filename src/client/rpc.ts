/**
 * 浏览器侧管理 RPC 的唯一边界。
 *
 * 客户端不拼任何 HTTP URL：所有管理请求都经宿主已认证的 Connection 通道，
 * 打到固定的精确 Fetch 路由，方法名放在 payload 里。Host 侧对应的实现是
 * `src/host/control.ts` 的 `registerControl()`（`ROUTE_PATH` 必须与下面的
 * `RPC_ENDPOINT` 逐字一致）。
 *
 * 这里同时放两个客户端共享的小工具（`asRecord` / `messageOf`）：它们是
 * RPC 边界收窄错误与响应所必需的，放在同一层可以避免 dialog/settings 各写
 * 一份。
 */

/** 管理 RPC 的路由端点；与 Host 侧 control.ts 的 `ROUTE_PATH` 一致。 */
export const RPC_ENDPOINT = 'session-webhook-rpc';

/**
 * locale 绑定后的翻译函数形状。
 *
 * 由 `ctx.locale.bind('session-webhook')` 产出；参数用 `{name}` 占位。
 */
export type Translate = (key: string, params?: Record<string, string | number>) => string;

/**
 * 一次管理调用。
 *
 * @param method  管理方法名，如 `config/get`、`hooks/list`。
 * @param payload 方法参数对象；缺省按空对象发送。
 * @param signal  可选的取消信号。
 * @returns Host 返回的 `value`（失败时抛 `RpcError`）。
 */
export type RpcClient = <T = unknown>(
    method: string,
    payload?: unknown,
    signal?: AbortSignal,
) => Promise<T>;

/**
 * 只读服务查询面，等价于 Cordis 的 `ctx.get(name)`。
 *
 * 只声明用到的那一个方法，避免把整个宿主 Context 类型拖进来。
 */
export interface ServiceLookup {
    get(name: string): unknown;
}

/** 管理调用失败：`code` 来自 Host 的 `error.code`，供 UI 决定文案分支。 */
export class RpcError extends Error {
    readonly code: string;

    constructor(code: string, message: string) {
        super(message);
        this.name = 'RpcError';
        this.code = code;
    }
}

/** Connection 服务的最小结构（只用到 `rpc.call`）。 */
interface ConnectionLike {
    rpc: {
        call(
            channel: string,
            endpoint: string,
            payload: unknown,
            signal?: AbortSignal,
        ): Promise<unknown>;
    };
}

/** 宿主 Connection 的 envelope：`{ok:true,value}` / `{ok:false,error}`。 */
interface RpcEnvelope {
    ok?: unknown;
    value?: unknown;
    error?: { code?: unknown; message?: unknown } | null;
}

/** 响应体收窄成普通对象；数组与 null 都不算。 */
export function asRecord(value: unknown): Record<string, unknown> | null {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
    return value as Record<string, unknown>;
}

/** 从任意抛出物里取一条可展示的消息。 */
export function messageOf(error: unknown): string {
    if (error !== null && typeof error === 'object' && 'message' in error) {
        const message = (error as { message?: unknown }).message;
        if (typeof message === 'string' && message !== '') return message;
    }
    return String(error);
}

/** 结构收窄：只认带 `rpc.call` 的 Connection。 */
function isConnection(value: unknown): value is ConnectionLike {
    const record = asRecord(value);
    if (record === null) return false;
    const rpc = asRecord(record.rpc);
    return rpc !== null && typeof rpc.call === 'function';
}

/**
 * 创建管理 RPC 客户端。
 *
 * 通过 `ctx.get('connection')` 解析服务，而不是读 `ctx.connection` 属性：
 * 没有注入 `connection` 的 fiber 上，属性读取本身会抛
 * `cannot get property "connection" without inject`，永远走不到下面这条
 * 可读的错误分支。
 *
 * @param ctx 浏览器插件 context（只需要 `get`）。
 * @returns 绑定到当前连接的调用函数。
 */
export function createRpc(ctx: ServiceLookup): RpcClient {
    return async function rpc<T = unknown>(
        method: string,
        payload?: unknown,
        signal?: AbortSignal,
    ): Promise<T> {
        const connection = typeof ctx.get === 'function' ? ctx.get('connection') : undefined;
        if (!isConnection(connection)) {
            throw new RpcError(
                'connection-unavailable',
                'session-webhook: the browser Connection service is unavailable',
            );
        }
        // 一条精确 Fetch 路由承载全部管理方法；方法名随 payload 走。
        const result = await connection.rpc.call(
            '/api',
            RPC_ENDPOINT,
            { method, payload: payload ?? {} },
            signal,
        );
        const envelope = asRecord(result) as RpcEnvelope | null;
        if (envelope === null || envelope.ok !== true) {
            const failure = asRecord(envelope?.error);
            const code = typeof failure?.code === 'string' ? failure.code : 'unknown-error';
            const message = typeof failure?.message === 'string' ? failure.message : 'management call failed';
            throw new RpcError(code, message);
        }
        return envelope.value as T;
    };
}
