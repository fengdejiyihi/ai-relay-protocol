/** relay-supplier.mjs 的类型（给 TypeScript 里引用它的测试和工具用；命令行本身是零依赖的纯 JS）。 */

export declare const VERSION: string;

export declare class CliError extends Error {
  exitCode: number;
  constructor(message: string, exitCode?: number);
}

export interface RunOptions {
  /** 授权和验收结果的轮询间隔（毫秒），不给按服务端的 interval / retry-after。测试用。 */
  pollMs?: number;
  /** 拿到短码时回调（短码给人看，不是秘密）。 */
  onCode?: (userCode: string) => void;
  /** 授权页上显示的客户端名。 */
  name?: string;
}

export interface UpResult {
  relay: string;
  supplier_id?: string;
  created?: boolean;
  version?: number;
  /** active 这一版已上线（AI 能不能搜到看 live）；pending_review 审核中；green 验收全绿没提交；rejected 被驳回。 */
  state?: "active" | "pending_review" | "green" | "rejected";
  live?: boolean;
  next?: "deploy";
  exitCode: number;
}

export interface Config {
  path: string;
  base: string;
  relay: string;
  supplierId?: string;
  manifestPath: string;
  inputsPath?: string;
  secretFile?: string;
  secretVar: string;
  secretCommand?: string;
  deploy?: string;
}

export declare function parseArgs(argv: string[]): { command: string; flags: Record<string, string | true> };
export declare function loadConfig(path: string): Config & { raw: unknown; supplier: Record<string, unknown> };
export declare class SecretConflictError extends Error {}
export declare function writeSecretToFile(file: string, varName: string, secret: string): { file: string; mode: number };
export declare function fallbackSecretPath(supplierId: string): string;
export declare function deliverSecret(
  cfg: Pick<Config, "base" | "secretVar" | "secretFile" | "secretCommand">,
  supplierId: string,
  secret: string,
): Promise<{ delivered: boolean; where: string[]; fallback?: string }>;
export declare function blockingChecks(report: unknown): Array<{ id: string; status: string; title?: string; detail?: string }>;
export declare function login(relay: string, opts?: RunOptions): Promise<string>;
export declare function up(flags: Record<string, string | true>, opts?: RunOptions): Promise<UpResult>;
export declare function main(argv?: string[], opts?: RunOptions): Promise<number>;
export declare function relayUrl(value: unknown): string;
