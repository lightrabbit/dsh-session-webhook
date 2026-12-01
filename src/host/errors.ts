/**
 * HTTP 面与管理 RPC 面共享的稳定失败词汇。
 *
 * 线上脚本靠 `error.code` 判断该重试还是该改配置，所以 code 是契约的一部分：
 * 只能新增，不能改名。
 */

/** 在 `error.details` 里带出去的附加上下文（重试提示、冲突端点等）。 */
export type ErrorDetails = Record<string, unknown>;

/** 带稳定 code 的领域失败：HTTP 状态码与 wire 上的错误包络都由它决定。 */
export class InjectError extends Error {
    /** 稳定的机器可读 code（同时是 wire 上的 `error.code`）。 */
    readonly code: string;
    /** 该失败对应的 HTTP 状态码。 */
    readonly status: number;
    /** 附加细节，原样进 wire 的 `error.details`。 */
    readonly details: ErrorDetails;

    /**
     * @param code 稳定的机器可读 code。
     * @param message 人能读的原因。
     * @param options HTTP 状态码（默认 400）与附加细节。
     */
    constructor(code: string, message: string, options: { status?: number; details?: ErrorDetails } = {}) {
        super(message);
        this.name = 'InjectError';
        this.code = code;
        this.status = options.status ?? 400;
        this.details = options.details ?? {};
    }
}

/**
 * 构造一个领域失败。
 * @param status 投递面返回的 HTTP 状态码。
 * @param code 稳定的机器可读 code。
 * @param message 人能读的原因。
 * @param details 附加的 wire 细节。
 */
export function fail(status: number, code: string, message: string, details?: ErrorDetails): InjectError {
    return new InjectError(code, message, { status, details });
}

/** wire 上的失败包络（`{ ok: false, error }` 的里层）。 */
export interface Failure {
    code: string;
    message: string;
    details: ErrorDetails;
}

/**
 * 把任意抛出值窄化成 wire 失败形状。
 * @param error 捕获到的任意值。
 * @returns 稳定的三方字段包络。
 */
export function asFailure(error: unknown): Failure {
    if (error instanceof InjectError) {
        return { code: error.code, message: error.message, details: error.details };
    }
    return {
        code: 'delivery-failed',
        message: error instanceof Error ? error.message : String(error),
        details: {},
    };
}

/**
 * 取一个失败该用的 HTTP 状态码。
 * 原型里是「任何带数字 status 的错误都沿用它的 status」，这里保留同一口径，
 * 因为 node:http 之外还有别的层会抛带 status 的错误。
 * @param error 捕获到的任意值。
 */
export function statusOf(error: unknown): number {
    const status = typeof error === 'object' && error !== null ? Reflect.get(error, 'status') : undefined;
    return typeof status === 'number' ? status : 500;
}
