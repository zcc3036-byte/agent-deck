import * as claude from './claude.js';
import * as codex from './codex.js';
import * as dsh from './dsh.js';
import * as workbuddy from './workbuddy.js';
import * as mock from './mock.js';
import * as cli from './cli.js';

/** 全部适配器都是「直连调度」：面板直接拉起/续接进程，不通过共享工作区文件收发任务 */
export const ADAPTERS = { claude, codex, dsh, workbuddy, mock, cli };
