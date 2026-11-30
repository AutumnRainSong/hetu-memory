/**
 * P0-B1 · Strict / 非 Strict 双模式行为验证（辅助函数级 + 端到端级）。
 *
 * 目的：证明「前置条件缺失」在严格模式下**必然失败**、在非严格模式下**仅放行**，
 * 并证明「业务失败」永远不会被包装成 skip。
 *
 * 这是 fail-open 修复的**自证测试**：如果将来有人把 strict 判据改回去，本文件立即红。
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import {
  preconditionMissing,
  strictMode,
  notApplicable,
  gapOrSkip,
} from './_helpers.ts';

const ORIGINAL = process.env.R4_QA_STRICT;

describe('F-B1 · strictMode() 读取环境变量', () => {
  afterEach(() => {
    if (ORIGINAL === undefined) delete process.env.R4_QA_STRICT;
    else process.env.R4_QA_STRICT = ORIGINAL;
  });

  it("R4_QA_STRICT='1' → strictMode()===true", () => {
    process.env.R4_QA_STRICT = '1';
    expect(strictMode()).toBe(true);
  });

  it("未设置 R4_QA_STRICT → strictMode()===false", () => {
    delete process.env.R4_QA_STRICT;
    expect(strictMode()).toBe(false);
  });

  it("R4_QA_STRICT='0' → strictMode()===false（只有 '1' 才算严格）", () => {
    process.env.R4_QA_STRICT = '0';
    expect(strictMode()).toBe(false);
  });
});

describe('F-B1 · preconditionMissing：前置缺失在 strict 下必须抛错', () => {
  afterEach(() => {
    if (ORIGINAL === undefined) delete process.env.R4_QA_STRICT;
    else process.env.R4_QA_STRICT = ORIGINAL;
    vi.restoreAllMocks();
  });

  it('strict 模式 → throw（不得静默通过）', () => {
    process.env.R4_QA_STRICT = '1';
    expect(() => preconditionMissing('F-X', '005 表不存在')).toThrow(/R4_QA_STRICT=1/);
  });

  it('非 strict 模式 → 仅 warn，返回 false，不抛', () => {
    delete process.env.R4_QA_STRICT;
    const spy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(preconditionMissing('F-X', '005 表不存在')).toBe(false);
    expect(spy).toHaveBeenCalled();
  });

  it('抛出的错误信息包含场景号与原因（可定位）', () => {
    process.env.R4_QA_STRICT = '1';
    let msg = '';
    try {
      preconditionMissing('F-9', 'blob_cleanup_tasks 不存在');
    } catch (e) {
      msg = (e as Error).message;
    }
    expect(msg).toContain('F-9');
    expect(msg).toContain('blob_cleanup_tasks 不存在');
  });
});

describe('F-B1 · gapOrSkip：业务缺口在 strict 下必须抛错（既有行为回归）', () => {
  afterEach(() => {
    if (ORIGINAL === undefined) delete process.env.R4_QA_STRICT;
    else process.env.R4_QA_STRICT = ORIGINAL;
  });

  it('strict → throw', () => {
    process.env.R4_QA_STRICT = '1';
    expect(() => gapOrSkip('F-11', '两 Provider 均成功')).toThrow(/契约要求的行为未满足/);
  });

  it('非 strict → 放行', () => {
    delete process.env.R4_QA_STRICT;
    expect(() => gapOrSkip('F-11', '两 Provider 均成功')).not.toThrow();
  });
});

describe('F-B1 · notApplicable：真正不适用必须用 it.skip，不得走辅助函数', () => {
  it('调用即抛（防止有人用它当静默跳过）', () => {
    expect(() => notApplicable('F-X', '该平台无 symlink 支持')).toThrow(/必须使用 it\.skip/);
  });
});

describe('F-B1 · 端到端：真实缺失前置时 strict 下用例必须红', () => {
  it('构造一个必然缺前置的场景，strict 下 preconditionMissing 抛错 → 不等于 pass', () => {
    process.env.R4_QA_STRICT = '1';
    // 模拟「005 未接入」分支：在 strict 下调用 preconditionMissing 必须让测试失败
    let threw = false;
    try {
      preconditionMissing('F-SIM', '模拟 005 表缺失');
    } catch {
      threw = true;
    }
    expect(threw).toBe(true);
    if (ORIGINAL === undefined) delete process.env.R4_QA_STRICT;
    else process.env.R4_QA_STRICT = ORIGINAL;
  });
});
