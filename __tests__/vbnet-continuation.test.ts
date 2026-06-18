/**
 * VB.NET implicit line continuation: a statement may span lines without the `_`
 * character — inside `(...)` (multi-line parameter/argument lists), inside array
 * literals, and after a trailing binary operator (`"a" &` / `x +`). The grammar
 * tolerates newlines in exactly those positions (newlines stay significant
 * elsewhere, so broken statements aren't merged). Without it, the call sites
 * inside such statements are lost to a parse error.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import CodeGraph from '../src';

describe('VB.NET implicit line continuation', () => {
  let dir: string;
  let cg: CodeGraph | undefined;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-vbcont-'));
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

  it('extracts calls inside multi-line param lists, arg lists, and operator continuations', async () => {
    fs.writeFileSync(
      path.join(dir, 'Repo.vb'),
      [
        'Public Class Repo',
        // Multi-line parameter list (newline right after `(`, no `_`).',
        '    Public Sub Load(',
        '        ByVal id As Integer,',
        '        ByVal name As String)',
        // Multi-line argument list whose argument is itself a `&`-continued
        // multi-line expression — the shape that previously errored and lost
        // every call on these lines.
        '        Dim row As Object = Query(',
        '            "SELECT a " &',
        '            "FROM t " &',
        '            "WHERE id=@p0", id)',
        '        Validate(row)',
        '    End Sub',
        '',
        '    Public Function Query(sql As String, id As Integer) As Object',
        '        Return Nothing',
        '    End Function',
        '',
        '    Public Sub Validate(row As Object)',
        '    End Sub',
        'End Class',
      ].join('\n'),
    );
    cg = CodeGraph.initSync(dir, { config: { include: ['**/*.vb'], exclude: [] } });
    await cg.indexAll();

    const callees = calleeNames(cg, 'Load');
    // The call inside the multi-line, &-continued argument list resolves…
    expect(callees).toContain('Query');
    // …and so does the statement right after it (proving the multi-line statement
    // didn't swallow the following line into a parse error).
    expect(callees).toContain('Validate');
  });
});
