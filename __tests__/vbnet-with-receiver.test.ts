/**
 * VB.NET `With`-receiver inference: a leading-dot call inside `With <target>` has an
 * implicit receiver. The vbnet extractor infers the target's type and qualifies the
 * call (`Type.Member`) so it resolves to the RIGHT method — instead of the bare member
 * name the core would otherwise record, which name-matches any same-named method (a
 * wrong-receiver false edge). When the type can't be inferred (a framework target), the
 * call is dropped rather than mis-resolved. See languages/vbnet.ts resolveCallName +
 * withReceiverType.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import CodeGraph from '../src';

describe('VB.NET With-receiver inference', () => {
  let dir: string;
  let cg: CodeGraph | undefined;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-vbwith-'));
  });
  afterEach(() => {
    cg?.destroy();
    cg = undefined;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function calleeQNames(g: CodeGraph, methodName: string): string[] {
    const m = g.searchNodes(methodName).map((r) => r.node).find((n) => n.name === methodName);
    if (!m) return [];
    return g
      .getOutgoingEdges(m.id)
      .filter((e) => e.kind === 'calls')
      .map((e) => g.getNode(e.target))
      .filter((n): n is NonNullable<typeof n> => !!n)
      .map((n) => n.qualifiedName || n.name);
  }

  it('qualifies leading-dot calls with the inferred With-target type', async () => {
    fs.writeFileSync(
      path.join(dir, 'App.vb'),
      [
        'Public Class Writer',
        '    Public Sub WriteLine(s As String)',
        '    End Sub',
        '    Public Sub Flush()',
        '    End Sub',
        'End Class',
        '',
        'Public Class Other',
        '    Public Sub WriteLine(s As String)', // a DIFFERENT WriteLine — must NOT be the target
        '    End Sub',
        'End Class',
        '',
        'Public Class Report',
        '    Private m_writer As Writer',
        '',
        '    Public Sub Render()',
        '        With m_writer',
        '            .WriteLine("hello")',
        '            .Flush()',
        '        End With',
        '    End Sub',
        'End Class',
      ].join('\n'),
    );
    cg = CodeGraph.initSync(dir, { config: { include: ['**/*.vb'], exclude: [] } });
    await cg.indexAll();

    const callees = calleeQNames(cg, 'Render');
    // Resolves to Writer's members specifically (the With target's type)…
    expect(callees.some((q) => q.includes('Writer') && q.includes('WriteLine'))).toBe(true);
    expect(callees.some((q) => q.includes('Writer') && q.includes('Flush'))).toBe(true);
    // …and NOT to Other.WriteLine (the wrong-receiver match a bare `.WriteLine` would allow).
    expect(callees.some((q) => q.includes('Other'))).toBe(false);
  });

  it('drops a leading-dot call when the receiver type cannot be inferred (no false edge)', async () => {
    fs.writeFileSync(
      path.join(dir, 'Loose.vb'),
      [
        'Public Class Helper',
        '    Public Sub DoThing()', // a same-named user method that a bare `.DoThing` would wrongly match
        '    End Sub',
        'End Class',
        '',
        'Public Class Caller',
        '    Public Sub Run(ctx As Object)', // ctx has no inferable VB type (Object/untyped)
        '        With ctx',
        '            .DoThing()',
        '        End With',
        '    End Sub',
        'End Class',
      ].join('\n'),
    );
    cg = CodeGraph.initSync(dir, { config: { include: ['**/*.vb'], exclude: [] } });
    await cg.indexAll();

    // ctx is typed `Object` (no user type), so the leading-dot call is dropped rather
    // than mis-resolved to Helper.DoThing.
    expect(calleeQNames(cg, 'Run').some((q) => q.includes('DoThing'))).toBe(false);
  });
});
