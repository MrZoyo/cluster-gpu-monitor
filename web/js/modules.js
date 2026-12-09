// 模块登记表：每个平台（裸金属、PAI……）用 Modules.register 登记自己，外壳（app.js）和首页（home.js）只按登记表拼装，
// 不认识具体平台。新增平台时写自己的脚本并在 index.html 加一行 <script>，不改外壳。
//
// 登记项：
//   key          地址前缀，#/<key>/... 归该模块
//   base         true 表示同时接管不带前缀的地址；只有它启用时，根路径直接显示它的总览，不出现首页
//   enabled      是否启用；init() 可在启动时探测后改写
//   order        顶栏切换顺序；homeOrder 为首页卡片顺序，缺省同 order
//   label()      名称
//   path()       入口地址
//   route(seg)   解析前缀之后的地址段，返回 { view, params, redirect? }，view 对应 Views[view]；不认识的地址返回 null，回到入口页
//   refresh(view)  自动刷新间隔（秒），不刷新则返回 null
//   homeCard(root) 首页卡片，返回 { node, loaded }；loaded 在数据写入卡片后完成，自行处理失败
//   health       顶栏状态灯。{ source, label, title(), sourcesId }：状态由视图调用 GM.setSourceHealth(source, …) 写入；
//                或 { poll() }：返回 { tone, text, title }
//   ranking      顶栏排行入口 { label(), path, active(view, params) }；不提供则隐藏入口
//   window       使用顶栏时间窗
//   notice()     页面顶部提示
//   interactive  这些元素上的点击计为用户操作，后台刷新不覆盖正在进行的操作
window.Modules = (() => {
  const list = [];
  const enabled = (by) => list.filter((m) => m.enabled).sort((a, b) => (a[by] ?? a.order) - (b[by] ?? b.order));
  return {
    register(module) { list.push(module); },
    all: () => list,
    get: (key) => list.find((m) => m.key === key),
    base: () => list.find((m) => m.base),
    enabled: () => enabled("order"),
    home: () => enabled("homeOrder"),
  };
})();
