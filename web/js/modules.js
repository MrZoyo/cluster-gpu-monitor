// 模块登记表：每个平台（裸金属、PAI……）用 Modules.register 登记自己，外壳（app.js）和首页（home.js）只按登记表拼装，
// 不认识具体平台。新增平台时写自己的脚本并在 index.html 加一行 <script>，不改外壳。
//
// 登记项（key、label、path、route、homeCard、health 必填，缺少或重名时登记失败，该模块不显示，其余模块照常）：
//   key          地址前缀，#/<key>/... 归该模块；不能与基础模块自己的地址段（cluster、host、gpu、ranking）重名
//   base         true 表示同时接管不带前缀的地址；只有它启用时，根路径直接显示它的总览，不出现首页
//   enabled      是否启用；init() 可在启动时探测后改写
//   order        顶栏切换顺序；homeOrder 为首页卡片顺序，缺省同 order
//   label()      名称
//   path()       入口地址
//   init()       启动时探测是否启用，可省略；出错只影响该模块
//   route(seg)   解析前缀之后的地址段，返回 { view, params, redirect? }，view 对应 Views[view]；不认识的地址返回 null，
//                回到入口页。地址解码抛出 URIError 时，外壳也会回到入口页
//   refresh(view, params)  自动刷新间隔（秒），不刷新则返回 null
//   homeCard(root) 首页卡片，返回 { node, loaded }。数据写入后完成 loaded，读取失败时令其 reject，
//                  首页负责保留这一张卡片的上次数据和标记读取失败。不要让整个首页刷新失败。
//   health       顶栏状态灯。{ source, label, title(), sourcesId }：状态由视图调用 GM.setSourceHealth(source, …) 写入，
//                首页显示这类模块里状态最差的一个；或 { poll(), homeSource? }：模块页轮询得到
//                { tone, text: [节点…], title }，首页可通过 homeSource 登记快照异常，避免额外轮询。
//   ranking      顶栏排行入口 { label(), path, active(view, params) }；不提供则隐藏入口
//   window       使用顶栏时间窗
//   notice()     页面顶部提示
//   interactive  这些元素上的点击计为用户操作，后台刷新不覆盖正在进行的操作
window.Modules = (() => {
  const list = [];
  const REQUIRED = ["key", "label", "path", "route", "homeCard", "health"];
  const enabled = (by) => list.filter((m) => m.enabled).sort((a, b) => (a[by] ?? a.order) - (b[by] ?? b.order));
  return {
    register(module) {
      const missing = REQUIRED.filter((field) => module?.[field] == null);
      if (missing.length) throw new Error(`module ${module?.key || "?"} lacks ${missing.join(", ")}`);
      if (list.some((m) => m.key === module.key)) throw new Error(`module ${module.key} is registered twice`);
      list.push(module);
    },
    all: () => list,
    get: (key) => list.find((m) => m.key === key),
    base: () => list.find((m) => m.base),
    enabled: () => enabled("order"),
    home: () => enabled("homeOrder"),
  };
})();
