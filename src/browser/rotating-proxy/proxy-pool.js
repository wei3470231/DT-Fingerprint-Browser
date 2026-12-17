'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { parseProxyString } = require('../../manager/proxy-parser');

/**
 * 高性能内存动态代理池管理器
 * - 专门用于加载并维护大批量代理文档 (支持上千到数万行)
 * - 支持 4 种主流格式 (单行一个，自动解析与清洗)
 * - 提供 O(1) 毫秒级单次连接随机抽取与轮询抽取算法
 */
class RotatingProxyPool {
  constructor(options = {}) {
    this.filePath = options.filePath || '';
    this.rules = options.rules || ''; // 适用的多域名规则 (分号分隔)
    this.mode = options.mode || 'random'; // 'random' | 'round-robin'
    this.proxies = [];
    this.currentIndex = 0;
    this.lastLoadedTime = 0;
  }

  /**
   * 从本地文件加载并解析代理列表 (仅在浏览器启动/代理池初始化时执行一次)
   */
  loadFromFile(filePath = this.filePath) {
    if (!filePath) {
      this.proxies = [];
      return { success: false, count: 0, error: '未指定代理文档路径' };
    }

    const resolvedPath = path.resolve(filePath);
    if (!fs.existsSync(resolvedPath)) {
      this.proxies = [];
      return { success: false, count: 0, error: `代理文档文件不存在: ${resolvedPath}` };
    }

    try {
      const content = fs.readFileSync(resolvedPath, 'utf8');
      return this.loadFromString(content, resolvedPath);
    } catch (err) {
      this.proxies = [];
      return { success: false, count: 0, error: `读取代理文档失败: ${err.message}` };
    }
  }

  /**
   * 从原始文本内容批量解析
   */
  loadFromString(rawText, sourcePath = '') {
    if (!rawText || typeof rawText !== 'string') {
      this.proxies = [];
      return { success: false, count: 0, error: '代理内容为空' };
    }

    const lines = rawText.split(/\r?\n/);
    const parsedList = [];
    const seen = new Set();

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line || line.startsWith('#') || line.startsWith('//')) {
        continue; // 忽略空行与注释
      }

      const parsed = parseProxyString(line);
      const portNum = parsed ? Number(parsed.port) : NaN;
      if (parsed && parsed.host && Number.isInteger(portNum) && portNum >= 1 && portNum <= 65535) {
        const key = `${parsed.type}://${parsed.username || ''}:${parsed.password || ''}@${parsed.host}:${portNum}`;
        if (!seen.has(key)) {
          seen.add(key);
          parsedList.push({
            id: `px_${parsedList.length + 1}`,
            type: (parsed.type || 'socks5').toLowerCase(),
            host: parsed.host,
            port: portNum,
            username: parsed.username || '',
            password: parsed.password || '',
            raw: line
          });
        }
      }
    }

    this.proxies = parsedList;
    this.filePath = sourcePath || this.filePath;
    this.currentIndex = 0;
    this.lastLoadedTime = Date.now();

    console.log(`[RotatingProxyPool] 成功从 "${sourcePath || '文本'}" 加载 ${parsedList.length} 条有效代理 (去重后)`);
    return {
      success: true,
      count: parsedList.length,
      sample: parsedList.length > 0 ? `${parsedList[0].type}://${parsedList[0].host}:${parsedList[0].port}` : null
    };
  }

  /**
   * 每次新连接创建时抽取一条代理
   * 优先随机分配，实现“只要有新连接创建，每一次都切换任意一个代理”
   */
  getProxy() {
    if (this.proxies.length === 0) {
      return null;
    }

    if (this.proxies.length === 1) {
      return this.proxies[0];
    }

    if (this.mode === 'round-robin') {
      const proxy = this.proxies[this.currentIndex];
      this.currentIndex = (this.currentIndex + 1) % this.proxies.length;
      return proxy;
    }

    // 默认: 随机抽取
    const randomIndex = Math.floor(Math.random() * this.proxies.length);
    return this.proxies[randomIndex];
  }

  /**
   * 获取指定数量的不同代理候选项 (供故障自动重试挑选)
   * - round-robin 模式：严格按序轮询并推进指针
   * - random 模式：O(count) 局部随机抽取（避免每连接 O(N) 全量洗牌），并保证连续两次连接首选不重复
   */
  getCandidates(count = 3) {
    const total = this.proxies.length;
    if (total === 0) return [];
    if (total === 1) return [this.proxies[0]];

    const actualCount = Math.max(1, Math.min(count, total));

    if (this.mode === 'round-robin') {
      const result = [];
      const start = this.currentIndex % total;
      for (let i = 0; i < actualCount; i++) {
        result.push(this.proxies[(start + i) % total]);
      }
      this.currentIndex = (start + 1) % total;
      this.lastAssignedIndex = start;
      return result;
    }

    // random 模式：O(actualCount) 局部采样，避免上万代理时每次连接洗牌整个数组
    const picked = new Set();
    let firstIdx = Math.floor(Math.random() * total);
    if (firstIdx === this.lastAssignedIndex) {
      firstIdx = (firstIdx + 1 + Math.floor(Math.random() * (total - 1))) % total;
    }
    picked.add(firstIdx);
    this.lastAssignedIndex = firstIdx;

    while (picked.size < actualCount) {
      picked.add(Math.floor(Math.random() * total));
    }

    const result = [];
    for (const idx of picked) {
      result.push(this.proxies[idx]);
    }
    return result;
  }

  getCount() {
    return this.proxies.length;
  }
}

module.exports = { RotatingProxyPool };
