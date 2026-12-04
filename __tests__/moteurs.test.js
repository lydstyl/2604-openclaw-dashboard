// Tests unitaires — lib/moteurs.js (page « Moteurs LLM », logique pure)
import { describe, it, expect } from 'vitest';
import {
  pickModel, fmtCtx, endpoint,
  hermesSnippet, dshSnippet, piSnippet, dshCredentialName,
  renderMoteursPage,
} from '../lib/moteurs';

const node = {
  id: 'marie', label: 'PC Marie', ip: '192.168.3.57', port: 8080,
  agent: 'Luna', hardware: '2 × RTX 5060 Ti 16 Go', os: 'Pop OS 24.04',
  engine: 'llama.cpp', vision: true, hermes_provider: 'marie-qwen',
  start: 'bash ~/start-default-llm.sh', notes: '',
  fallback_model: 'qwen3.8', fallback_ctx: 131072,
};

describe('pickModel', () => {
  it('prefère la donnée live quand le nœud répond', () => {
    const p = pickModel(node, { state: 'online', model: 'Swift-1.5.gguf', n_ctx: 262144 });
    expect(p.model).toBe('Swift-1.5.gguf');
    expect(p.ctx).toBe(262144);
    expect(p.fromLive).toBe(true);
  });
  it('retombe sur le fallback du JSON quand le nœud est hors ligne', () => {
    const p = pickModel(node, { state: 'offline', model: null, n_ctx: 0 });
    expect(p.model).toBe('qwen3.8');
    expect(p.ctx).toBe(131072);
    expect(p.fromLive).toBe(false);
  });
  it('tolère un nœud absent (null)', () => {
    const p = pickModel(node, null);
    expect(p.model).toBe('qwen3.8');
  });
});

describe('helpers', () => {
  it('endpoint finit toujours par /v1', () => {
    expect(endpoint(node)).toBe('http://192.168.3.57:8080/v1');
  });
  it('fmtCtx formate en k', () => {
    expect(fmtCtx(262144)).toContain('256k');
    expect(fmtCtx(0)).toBe('—');
  });
});

describe('snippets harnais', () => {
  it('hermes : base_url /v1, provider du JSON, contextWindow live', () => {
    const s = hermesSnippet(node, 'qwen3.8', 131072);
    expect(s).toContain('base_url: http://192.168.3.57:8080/v1');
    expect(s).toContain('contextWindow: 131072');
    expect(s).toContain('provider: marie-qwen');
    expect(s).toContain('default: qwen3.8');
  });
  it('dsh : baseURL /v1, credential non vide, contextWindow live', () => {
    const s = dshSnippet(node, 'qwen3.8', 131072);
    expect(s).toContain('baseURL: http://192.168.3.57:8080/v1');
    expect(s).toContain('api: openai-completions');
    expect(s).toContain('PC_MARIE_API_KEY: local');
    expect(s).toContain('contextWindow: 131072');
  });
  it('pi : JSON valide, même forme de provider que dsh', () => {
    const s = piSnippet(node, 'qwen3.8', 131072);
    const j = JSON.parse(s);
    expect(j.providers['pc-marie'].baseURL).toBe('http://192.168.3.57:8080/v1');
    expect(j.providers['pc-marie'].models[0].contextWindow).toBe(131072);
  });
  it('le nom de credential dsh est dérivé de l\'id du nœud', () => {
    expect(dshCredentialName({ id: 'boncoin' })).toBe('PC_BONCOIN_API_KEY');
    expect(dshCredentialName({ id: 'gabriel' })).toBe('PC_GABRIEL_API_KEY');
  });
});

describe('renderMoteursPage', () => {
  const four = [
    node,
    Object.assign({}, node, { id: 'gabriel', label: 'PC Gabriel', ip: '192.168.3.224' }),
    Object.assign({}, node, { id: 'louis', label: 'PC Louis', ip: '192.168.3.206' }),
    Object.assign({}, node, { id: 'boncoin', label: 'PC SkillORP', ip: '192.168.3.249' }),
  ];
  it('rend les 4 nœuds + le lien retour dashboard', () => {
    const html = renderMoteursPage({ staticNodes: four, liveNodes: [], ts: '17:00:00' });
    expect(html).toContain('PC Gabriel');
    expect(html).toContain('PC Marie');
    expect(html).toContain('PC Louis');
    expect(html).toContain('PC SkillORP');
    expect(html).toContain('href="/"');
    expect(html).toContain('← Dashboard');
  });
  it('fuse la donnée live sur la carte correspondante', () => {
    const html = renderMoteursPage({
      staticNodes: four,
      liveNodes: [{ id: 'marie', state: 'online', engine: 'llama', model: 'Swift-1.5-Qwen3.8-27B-Q4_K_M.gguf', quant: 'Q4_K_M', n_ctx: 131072, slots: 2 }],
      ts: '17:00:00',
    });
    expect(html).toContain('Swift-1.5-Qwen3.8-27B-Q4_K_M.gguf');
    expect(html).toContain('🟢 En ligne');
  });
  it('escapte les valeurs (pas de HTML injectable)', () => {
    const evil = Object.assign({}, node, { notes: '<script>alert(1)</script>' });
    const html = renderMoteursPage({ staticNodes: [evil], liveNodes: [], ts: '' });
    expect(html).not.toContain('<script>alert(1)');
    expect(html).toContain('&lt;script&gt;');
  });
});
