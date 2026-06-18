/**
 * VB.NET inheritance edges: `Inherits` / `Implements` are written as their own
 * line-terminated statements inside the type body (parsed as members), not as a
 * field on the type node, so the core's field-based inheritance extractor misses
 * them. languages/vbnet.ts emits the extends/implements references from a
 * visitNode hook instead. See VB grammar inherits_clause / implements_clause.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import CodeGraph from '../src';

describe('VB.NET inheritance edges', () => {
  let dir: string;
  let cg: CodeGraph | undefined;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-vbinherit-'));
  });
  afterEach(() => {
    cg?.destroy();
    cg = undefined;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function edgeTargets(g: CodeGraph, typeName: string, kind: string): string[] {
    const n = g.searchNodes(typeName).map((r) => r.node).find((x) => x.name === typeName);
    if (!n) return [];
    return g
      .getOutgoingEdges(n.id)
      .filter((e) => e.kind === kind)
      .map((e) => g.getNode(e.target)?.name)
      .filter((x): x is string => !!x);
  }

  it('emits extends and implements edges from separate-line Inherits/Implements', async () => {
    fs.writeFileSync(
      path.join(dir, 'Domain.vb'),
      [
        'Namespace Acme',
        '    Public Interface IRepository(Of T)',
        '        Function GetById(id As Integer) As T',
        '    End Interface',
        '',
        '    Public MustInherit Class EntityBase',
        '        Public Property Id As Integer',
        '    End Class',
        '',
        '    Public Class Account',
        '        Inherits EntityBase',
        '        Implements IRepository(Of Account)',
        '',
        '        Public Function GetById(id As Integer) As Account Implements IRepository(Of Account).GetById',
        '            Return Nothing',
        '        End Function',
        '    End Class',
        'End Namespace',
      ].join('\n'),
    );
    cg = CodeGraph.initSync(dir, { config: { include: ['**/*.vb'], exclude: [] } });
    await cg.indexAll();

    // `Inherits EntityBase` → extends edge (generic base name resolved bare).
    expect(edgeTargets(cg, 'Account', 'extends')).toContain('EntityBase');
    // `Implements IRepository(Of Account)` → implements edge (generic args stripped).
    expect(edgeTargets(cg, 'Account', 'implements')).toContain('IRepository');
  });
});
