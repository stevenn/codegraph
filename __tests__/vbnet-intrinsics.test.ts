/**
 * VB.NET intrinsic-call filtering: bare intrinsics (`UBound`, `Len`, `Left`, …)
 * name-match onto same-named user symbols and manufacture false `calls` edges.
 * They are filtered ONLY when no real method/function declares the name, so a
 * `UBound`→field or `Left`→enum-member edge is dropped while a genuine user
 * method named after an intrinsic still resolves. See ReferenceResolver
 * isBuiltInOrExternal + VB_BUILT_INS.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import CodeGraph from '../src';

describe('VB.NET intrinsic-call filtering', () => {
  let dir: string;
  let cg: CodeGraph | undefined;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-vbintrinsics-'));
  });
  afterEach(() => {
    cg?.destroy();
    cg = undefined;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function calleeNames(g: CodeGraph, methodName: string): string[] {
    const m = g.searchNodes(methodName).map((r) => r.node).find((n) => n.name === methodName);
    if (!m) return [];
    return g
      .getOutgoingEdges(m.id)
      .filter((e) => e.kind === 'calls')
      .map((e) => g.getNode(e.target)?.name)
      .filter((n): n is string => !!n);
  }

  it('drops intrinsic calls that collide with a non-callable, keeps real method calls', async () => {
    fs.writeFileSync(
      path.join(dir, 'Sample.vb'),
      [
        'Public Class Sample',
        // A field that happens to share an intrinsic name — `UBound(arr)` must NOT
        // resolve to it.
        '    Private UBound As Integer',
        '',
        '    Public Sub Process(items As Object())',
        '        Dim n As Integer = UBound(items)',  // intrinsic, not a call to the field
        '        Dim s As Integer = MeasureLen("hi")', // real user method, must resolve
        '    End Sub',
        '',
        '    Public Function MeasureLen(text As String) As Integer',
        '        Return Len(text)', // `Len` intrinsic — no user method named Len, so no edge
        '    End Function',
        'End Class',
      ].join('\n'),
    );
    cg = CodeGraph.initSync(dir, { config: { include: ['**/*.vb'], exclude: [] } });
    await cg.indexAll();

    const callees = calleeNames(cg, 'Process');
    // The intrinsic UBound must not have produced a call edge to the field.
    expect(callees).not.toContain('UBound');
    // The genuine user method call resolves.
    expect(callees).toContain('MeasureLen');

    // `Len` has no user method of that name, so it produces no edge either.
    expect(calleeNames(cg, 'MeasureLen')).not.toContain('Len');
  });

  it('keeps a call to a user method that shares an intrinsic name', async () => {
    fs.writeFileSync(
      path.join(dir, 'Strings.vb'),
      [
        'Public Class Strings',
        // A real user method named after an intrinsic — calls to it must resolve.
        '    Public Function Len(value As String) As Integer',
        '        Return value.Length',
        '    End Function',
        '',
        '    Public Sub Use()',
        '        Dim n As Integer = Len("abc")',
        '    End Sub',
        'End Class',
      ].join('\n'),
    );
    cg = CodeGraph.initSync(dir, { config: { include: ['**/*.vb'], exclude: [] } });
    await cg.indexAll();

    // `Len` IS declared as a method here, so the builtin guard must not filter it.
    expect(calleeNames(cg, 'Use')).toContain('Len');
  });
});
