const dot =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
const request = { op: 'render', backend: 'media-renderer', format: 'png', width: 760 }

export const html = {
  ...request,
  contentType: 'html',
  height: 532,
  content: `<!doctype html>
<html lang="zh-CN"><head><style>
*{box-sizing:border-box} body{min-height:100vh;background:#f7f6ef;color:#163e39;padding:34px 40px}
header,footer,.key{display:flex;align-items:center;justify-content:space-between}
header{font-size:14px;letter-spacing:2px;color:#48635b}
header b{color:#0b6956}h1{font-size:36px;margin:16px 0 4px;letter-spacing:1px}
p{font-size:16px;color:#53746b;margin:0}
figure{margin:26px 0 15px;position:relative}
svg{display:block;width:100%}svg text{font-size:13px;fill:#405e56}
section{display:grid;grid-template-columns:repeat(3,1fr);border-top:1px solid #cbd7ca;padding-top:13px}
section div{font-size:14px;color:#416158}strong{font:600 26px/1.5 Arial,sans-serif;color:#143e36;margin-right:6px}
footer{color:#527169;font-size:13px;margin-top:20px}img{border-radius:50%;vertical-align:middle;margin-right:6px}
</style></head><body>
<header><b>山野手记　/　路线 07</b><span>西岭 · 徒步观察</span></header>
<h1>从溪谷走向云杉林</h1>
<p>沿河岸缓慢爬升，翻过山脊后折返。将登顶前的一段陡坡留给清晨。</p>
<figure><svg viewBox="0 0 680 180">
<defs><linearGradient id="shade" x2="0" y2="1"><stop stop-color="#78ba9e"/><stop offset="1" stop-color="#e4eee1"/></linearGradient></defs>
<path d="M0 38H680M0 88H680M0 138H680" stroke="#cad6cb" stroke-dasharray="4 4"/>
<path d="M0 138L60 112L93 118L147 88L192 96L240 74L280 85L348 40L380 58L422 27L478 78L510 72L551 105L580 99L632 122L680 129V147H0Z" fill="url(#shade)"/>
<path d="M0 138L60 112L93 118L147 88L192 96L240 74L280 85L348 40L380 58L422 27L478 78L510 72L551 105L580 99L632 122L680 129" stroke="#17705b" stroke-width="3" fill="none" stroke-linejoin="round"/>
<circle cx="422" cy="27" r="6" stroke="white" stroke-width="2" fill="#d56236"/>
<text x="436" y="20">山脊　1,820 m</text><text x="0" y="169">溪谷起点</text><text x="310" y="169">4.2 km</text><text x="622" y="169">林场出口</text>
</svg></figure>
<section><div>路线长度<br><strong>8.4</strong>公里</div><div>累计爬升<br><strong>536</strong>米</div><div>预计用时<br><strong>3.5</strong>小时</div></section>
<footer><span><img width="10" height="10" src="${dot}">海拔最高点</span><span>示例路线 · 仅供排版演示</span></footer>
</body></html>`
}

export const markdown = {
  ...request,
  contentType: 'markdown',
  height: 656,
  content: [
    '# 清晨的山间观察记录',
    '晨雾散去，**云杉林**里响起鸟鸣。返回时，将两次观察结果放在一起复核。',
    '> 记录时请保留原始时间，重复观察同一地点时注明光照条件。',
    '## 采样点与天气',
    '| 地点 | 时间 | 天气 | 气温 |\n| :--- | :---: | :--- | ---: |\n| 溪谷 | 07:20 | 薄雾 | 12 ℃ |\n| 山脊 | 09:10 | 晴朗 | 16 ℃ |',
    '- 检查 *风向* 与林下湿度\n- 将照片编号写入 `notes.md`，附上[路线图](#map)',
    '```js\nconst site = "云杉林"\nconsole.log(site, "复核完成")\n```'
  ].join('\n\n')
}
export const tiny = { ...html, width: 320, height: 100, content: '<p>中文 · 将来与重复</p>' }
