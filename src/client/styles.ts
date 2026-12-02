/**
 * 客户端样式表（document 级，一次注入）。
 *
 * 所有颜色/圆角/阴影都来自宿主主题层（ui-theme）：
 *   radius   --dsw-radius-xs 4 / sm 8 / md 12 / lg 16 / xl 20 / panel 28
 *   surface  --dsw-alias-bg-layer-1/2/3、--dsw-alias-settings-card-fill
 *   border   --dsw-alias-border-l1..l4、--dsw-alias-settings-card-stroke（.5px 细线）
 *   focus    全局 focus.css 的 focus ring（这里只调 outline-offset）
 *   controls 输入/按钮 36px 高、14/22 字号、--dsw-radius-md；菜单行 34px
 *
 * 因此样式表里没有任何字面颜色（`#hex` / `rgb()`）：否则切主题、切明暗、
 * 调字号都会失真。`scripts/verify-client.mjs` 有断言守着这两条。
 */

/** 由 Host 主题变量支撑的全部插件样式。 */
export const STYLES = `
/* ── 会话菜单里的入口行：抄宿主 MenuItemButton 的规格（34px 高、14/22 字号）── */
.si-menu-row{display:flex;align-items:center;gap:6px;width:100%;min-height:34px;padding:6px 8px;
  border:none;border-radius:var(--dsw-radius-md);background:transparent;cursor:pointer;
  font-family:inherit;font-size:13px;line-height:20px;color:var(--dsw-alias-label-primary);text-align:left}
.si-menu-row:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}
.si-menu-row:focus-visible:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);outline:none}
.si-menu-row:disabled{opacity:.4;cursor:not-allowed}
.si-menu-icon{display:inline-flex;flex:none;width:14px;height:14px;align-items:center;justify-content:center;
  color:var(--dsw-alias-menu-icon)}
.si-menu-icon svg{width:14px;height:14px}
.si-menu-label{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}

/* ── 端点弹层：抄宿主 Modal（无模糊遮罩、28px 圆角、layer-2 表面）── */
.si-backdrop{position:fixed;inset:0;display:flex;align-items:center;justify-content:center;
  padding:max(24px,var(--dsh-frame-overlay-top,24px)) 24px;background:var(--dsw-alias-bg-mask-1);
  pointer-events:auto;z-index:60}
.si-panel{box-sizing:border-box;position:relative;width:min(720px,100%);max-height:82vh;overflow:auto;
  padding:0 0 24px;border:0;border-radius:var(--dsw-radius-panel);
  background:var(--dsw-alias-bg-layer-2);box-shadow:var(--dsw-elevation-prominent);
  color:var(--dsw-alias-label-primary);font-size:13px;line-height:20px}
.si-head{display:flex;align-items:flex-start;gap:8px;padding:22px 14px 12px 24px}
.si-title{font-size:16px;line-height:24px;font-weight:500;color:var(--dsw-alias-label-primary)}
.si-sub{margin-top:2px;font-size:13px;line-height:20px;color:var(--dsw-alias-label-secondary)}
.si-close{flex:none;display:inline-flex;align-items:center;justify-content:center;
  margin-left:auto;width:28px;height:28px;border:none;border-radius:var(--dsw-radius-sm);
  background:transparent;color:var(--dsw-alias-label-secondary);font-size:16px;line-height:1;cursor:pointer}
.si-close:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}

/* ── 控件：输入、下拉、按钮统一 36px 高、radius-md；字号跟随宿主输入框的 13px ── */
.si-form{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin:20px 24px 16px}
/* 控件基线：逐属性对齐宿主设置页里的文本输入框，源头是
   dsh-client-ui-settings-plugin-inventory 的 .qSYn7G_search input：
     border .5px solid var(--dsw-alias-border-l4) / radius-md / bg-layer-1
     height 36px / font-size 13px / outline none
   注意是 .5px 而不是 1px；背景是 layer-1（比面板的 layer-2 更凹陷）而不是 layer-3。
   输入类与 select/数字框共用这套外观，只有宽度和内边距各自不同。 */
.si-input,.si-select,.si-num{box-sizing:border-box;height:36px;
  border:.5px solid var(--dsw-alias-border-l4);border-radius:var(--dsw-radius-md);
  background:var(--dsw-alias-bg-layer-1);
  font-family:inherit;font-size:13px;line-height:normal;color:var(--dsw-alias-label-primary)}
.si-input{padding:0 12px}
.si-input::placeholder{color:var(--dsw-alias-label-tertiary)}
/* 焦点环跟随宿主设置页的写法：边框变色 + 2px 柔光，而不是浏览器默认 outline
   （默认 outline 在这套 token 下几乎不可见）。
   注意这里直接写 --dsw-alias-state-business-primary，不要再包一层
   var(--dsw-focus-ring-color, …)：那个变量在宿主的这个层级是**已定义但值为空**，
   而 CSS 里空值不会触发 var() 的 fallback，会导致 border-color 变成透明。 */
.si-input:focus-visible,.si-select:focus-visible,.si-num:focus-visible{
  outline:none;
  border-color:var(--dsw-alias-state-business-primary);
  box-shadow:0 0 0 2px color-mix(in srgb,var(--dsw-alias-state-business-primary) 18%,transparent)}
.si-input:disabled{color:var(--dsw-alias-label-tertiary);cursor:not-allowed}
/* 只读（direct 行的入口名）：外观要能看出不可编辑，否则用户会去点它。 */
.si-input[readonly]{color:var(--dsw-alias-label-secondary);
  background:transparent;border-color:var(--dsw-alias-border-l2);cursor:default}
/* 三态选择器：与输入同高的槽，里面是一颗药丸。 */
.si-modes{display:inline-flex;align-items:center;gap:2px;box-sizing:border-box;height:36px;padding:2px;
  border:1px solid var(--dsw-alias-border-l4);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-3)}
.si-mode{height:30px;padding:0 10px;border:none;border-radius:var(--dsw-radius-sm);background:transparent;
  color:var(--dsw-alias-label-secondary);font-family:inherit;font-size:13px;line-height:18px;cursor:pointer}
.si-mode:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.si-mode:focus-visible{outline-offset:1px}
.si-mode-active{background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);
  box-shadow:inset 0 0 0 1px var(--dsw-alias-border-l2)}
.si-mode-wrap{position:relative;display:inline-flex}
/* 一行说明：悬停与键盘聚焦时出现。 */
.si-tip{display:none;position:absolute;top:calc(100% + 8px);right:0;left:auto;z-index:10;box-sizing:border-box;
  width:min(264px,calc(100vw - 48px));
  padding:8px 10px;border:.5px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md);
  background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);
  font-size:12px;line-height:18px;font-weight:400;text-align:left;white-space:normal;
  box-shadow:var(--dsw-elevation-prominent);pointer-events:none}
.si-mode-wrap:hover .si-tip,.si-mode-wrap:focus-within .si-tip{display:block}
/* 表单右侧的 chip 气泡向左开；行内左侧的徽标气泡向右开。 */
.si-row .si-tip{left:0;right:auto}
.si-name{flex:1 1 180px;min-width:140px}
.si-tags{flex:1 1 140px;min-width:120px}
.si-btn{box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;gap:4px;
  height:36px;padding:0 14px;border:none;border-radius:var(--dsw-radius-md);background:transparent;
  color:var(--dsw-alias-label-primary);font-family:inherit;font-size:14px;line-height:22px;
  cursor:pointer;white-space:nowrap}
.si-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}
/* 按钮焦点环与输入类同一套：UA 默认 outline 在这套 token 下几乎不可见。
   注意别包 var(--dsw-focus-ring-color, …)——该变量在宿主此层是空值，
   CSS 里空值不触发 fallback（见输入类的注释与断言）。 */
.si-btn:focus-visible{outline:none;
  box-shadow:0 0 0 2px color-mix(in srgb,var(--dsw-alias-state-business-primary) 30%,transparent)}
.si-btn[disabled]{opacity:.4;cursor:not-allowed}
.si-btn-outline{border:.5px solid var(--dsw-alias-border-l3)}
.si-btn-outline:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}
.si-btn-primary{background:var(--dsw-alias-button-primary-fill);color:var(--dsw-alias-label-primary-foreground)}
.si-btn-primary:disabled{background:var(--dsw-alias-button-primary-fill);opacity:.4}
/* 宿主主按钮 hover 是**变亮**（button-primary-hover），不是降透明度变暗。 */
.si-btn-primary:hover:not(:disabled){background:var(--dsw-alias-button-primary-hover);opacity:1}
.si-btn-danger{color:var(--dsw-alias-state-error-primary);border:none}
.si-btn-danger:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover-danger)}
/* 行内小按钮：28px 高、12/18 字号、radius-sm（与宿主设置页行内操作一致）。 */
.si-btn-sm{height:28px;padding:0 10px;border-radius:var(--dsw-radius-sm);border:.5px solid var(--dsw-alias-border-l3);
  font-size:12px;line-height:18px}

/* ── 弹层里的端点列表与已创建区块 ── */
.si-list{display:flex;flex-direction:column;gap:8px;margin:0 24px}
.si-row{display:flex;align-items:center;gap:12px;flex-wrap:wrap;padding:12px;
  border:.5px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-lg)}
.si-row-main{flex:1 1 260px;min-width:0}
.si-row-actions{display:flex;flex:none;flex-wrap:wrap;gap:8px;justify-content:flex-end;margin-left:auto}
.si-row-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.si-row-name{font-weight:500;color:var(--dsw-alias-label-primary)}
.si-tag{font-size:11px;line-height:16px;padding:1px 8px;border-radius:999px;
  background:var(--dsw-alias-bg-layer-3);color:var(--dsw-alias-label-secondary)}
.si-badge{font-size:11px;line-height:16px;padding:1px 8px;border-radius:999px;
  border:.5px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-tertiary)}
/* agent 建的端点：agent 工具可以自行撤销它们，所以用警示色标出来。 */
.si-badge-agent{color:var(--dsw-alias-state-warn-label);border-color:var(--dsw-alias-border-l3)}
.si-url{margin-top:8px;font-family:var(--ds-font-family-code,ui-monospace,SFMono-Regular,Menlo,monospace);
  font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);word-break:break-all}
.si-row-actions .si-btn{height:28px;padding:0 10px;border-radius:var(--dsw-radius-sm);
  font-size:12px;line-height:18px;border:.5px solid var(--dsw-alias-border-l3)}
.si-row-actions .si-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}
.si-meta{margin-top:8px;color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:18px}
.si-error{margin:12px 24px 0;color:var(--dsw-alias-state-error-primary);font-size:12px;line-height:18px}
.si-note{margin:20px 24px 0;padding-top:12px;border-top:.5px solid var(--dsw-alias-separator-primary);
  color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:18px}
.si-warn{margin:0 24px 12px;padding:8px 12px;border-radius:var(--dsw-radius-md);font-size:12px;line-height:18px;
  color:var(--dsw-alias-state-warn-primary);background:var(--dsw-alias-interactive-bg-hover)}
.si-created{margin:0 24px 16px;padding:12px;border-radius:var(--dsw-radius-lg);
  border:.5px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1)}
.si-created-url{font-family:var(--ds-font-family-code,ui-monospace,SFMono-Regular,Menlo,monospace);
  font-size:12px;line-height:18px;word-break:break-all;margin:6px 0;color:var(--dsw-alias-label-primary)}
.si-created-base{margin-top:6px;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}
/* 多入口时按入口名列路径文件；完整 URL 仍然只在上面那一行出现。 */
.si-created-files{display:flex;flex-direction:column;gap:4px;margin-top:8px}
.si-created-file{display:flex;align-items:baseline;gap:8px;font-size:12px;line-height:18px}
.si-created-file-name{flex:none;min-width:72px;color:var(--dsw-alias-label-secondary)}
.si-created-file-path{font-family:var(--ds-font-family-code,ui-monospace,SFMono-Regular,Menlo,monospace);
  font-size:12px;line-height:18px;color:var(--dsw-alias-label-primary);word-break:break-all}
.si-code{font-family:var(--ds-font-family-code,ui-monospace,SFMono-Regular,Menlo,monospace);
  font-size:11px;line-height:16px;white-space:pre-wrap;word-break:break-all;
  color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-markdown-code-block);
  padding:10px 12px;border-radius:var(--dsw-radius-md);margin-top:8px}
.si-empty{margin:0 24px;color:var(--dsw-alias-label-tertiary)}
.si-inline{display:flex;gap:8px;align-items:center;flex-wrap:wrap}

/* ── 插件设置页：整体布局照宿主 Settings 页（ui-settings-models 的 section/card 参数）──
   宿主 settings.section 的容器已经给了 0 24px 24px 的内边距与滚动，所以这里只排内容。 */
.si-page{display:flex;flex-direction:column;gap:12px;max-width:720px;color:var(--dsw-alias-label-primary)}
.si-page-title{margin:0;font-size:16px;font-weight:500;line-height:24px}
.si-page-intro{margin:0;font-size:14px;line-height:22px;color:var(--dsw-alias-label-tertiary)}
.si-page-body{display:flex;flex-direction:column;gap:12px}
.si-group{display:flex;flex-direction:column;gap:10px}
.si-group+.si-group{margin-top:12px}
.si-group-head-row{display:flex;align-items:center;justify-content:space-between;gap:12px}
.si-group-head{margin:0;font-size:12px;font-weight:600;line-height:18px;
  letter-spacing:.06em;color:var(--dsw-alias-label-tertiary)}
.si-group-desc{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}
.si-card{display:flex;flex-direction:column;gap:0;box-sizing:border-box;
  border:.5px solid var(--dsw-alias-settings-card-stroke);border-radius:var(--dsw-radius-xl);
  background:var(--dsw-alias-settings-card-fill);padding:12px 14px}
.si-field{display:flex;flex-direction:column;gap:6px;min-width:0}
.si-field-label{font-size:12px;font-weight:500;line-height:18px;color:var(--dsw-alias-label-secondary)}
.si-field-help{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}
/* 宿主 Settings 页的行：标题+说明在左，控件在右，行间一条 hairline。
   数值同宿主：padding 16px 0、gap 8px、文本列 padding-right 48px（宿主给的留白）。
   注意：类名刻意用 .si-setting-row 而不是 .si-row —— 后者是端点弹层列表行的类名
   （见上方「弹层里的端点列表」一节）。同名会让后定义的 padding 覆盖先定义的，
   表现为弹层行内边距塌成 0、设置页行多出一圈框（QA 实测的 P0 回归）。 */
.si-setting-row{display:flex;align-items:center;gap:8px;padding:16px 0;
  border-bottom:.5px solid var(--dsw-alias-border-l2)}
.si-setting-row:last-child{border-bottom:none;padding-bottom:0}
.si-setting-row:first-child{padding-top:0}
.si-setting-row-text{display:flex;flex-direction:column;flex:1;gap:4px;min-width:0;padding-right:48px}
.si-setting-row-title{font-size:14px;line-height:22px;color:var(--dsw-alias-label-primary)}
.si-setting-row-desc{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}
.si-setting-row-control{display:inline-flex;align-items:center;gap:8px;flex:none}
.si-base-item{display:flex;flex-direction:column;gap:4px;padding:12px 0;
  border-bottom:.5px solid var(--dsw-alias-border-l2)}
.si-base-item:first-child{padding-top:0}
.si-base-item:nth-last-child(2){border-bottom:none}
.si-base-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.si-base-name{flex:0 0 160px;min-width:0}
.si-base-url{flex:1 1 200px;min-width:160px}
/* 下拉：宿主的「多选一」控件是填充式（bg-module-platform + 无描边 + 14/22 + padding 0 14），
   与文本输入框（.5px 描边 + 13px）是两套配方，这里照宿主的来。 */
.si-select{padding:0 14px;border:none;outline:none;
  background:var(--dsw-alias-bg-module-platform);
  font-size:14px;line-height:22px;border-radius:var(--dsw-radius-md)}
.si-select:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}
.si-select:disabled{color:var(--dsw-alias-label-tertiary);cursor:not-allowed}
/* 注意：这里必须用 width，不能用 flex-basis。
   这些输入曾在 .si-field（column 容器）里，那时 flex: 0 0 160px 会被当成**高度**，
   渲染出 160px 高的巨型输入框；改成固定 width 后与宿主控件的 36px 一致。 */
/* 数字框：去掉浏览器原生的上下箭头（input[type=number] 的 spinner）。
   宿主设置页的输入框没有这个元素，留着会让聚焦态看起来"不是同一个控件"；
   而且这三项都是大整数（1048576 这种），微调按钮没有实际用处——直接手输。
   文字左对齐，与宿主输入框一致。 */
.si-num{flex:none;width:132px;padding:0 12px;
  font-variant-numeric:tabular-nums;text-align:left;
  -moz-appearance:textfield;appearance:textfield}
.si-num::-webkit-outer-spin-button,.si-num::-webkit-inner-spin-button{
  -webkit-appearance:none;appearance:none;margin:0}
/* 「添加入口」：虚线占位条。高度取 36px 与同一组里的输入框/下拉对齐，
   否则卡片里会出现 44 与 36 两种控件节奏。字号跟控件基线 13px。 */
/* 「添加入口」：照宿主设置页的全宽虚线 add 按钮（44px / radius-lg / 14px / 带 + 号）。
   不要做成 36px 小按钮——那样读起来像同组里的第 4 个输入框。 */
.si-add{box-sizing:border-box;display:flex;align-items:center;justify-content:center;gap:6px;
  width:100%;height:44px;padding:0 14px;border:1px dashed var(--dsw-alias-border-l3);
  border-radius:var(--dsw-radius-lg);background:transparent;color:var(--dsw-alias-label-primary);
  font-family:inherit;font-size:14px;line-height:22px;cursor:pointer}
.si-add:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}
.si-add:disabled{opacity:.4;cursor:not-allowed}
/* 保存条吸底：页面在 1400×900 下内容高 823 / 可视 746，按老样子保存按钮要滚动才看得到。 */
.si-page-actions{position:sticky;bottom:0;z-index:1;
  display:flex;align-items:center;justify-content:flex-end;gap:12px;flex-wrap:wrap;
  padding:12px 0;background:var(--dsw-alias-bg-layer-2)}
.si-page-errors{margin:0;padding-left:18px;display:flex;flex-direction:column;gap:4px}
.si-invalid{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-state-error-primary)}
.si-saved{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-state-success-primary)}
.si-page-loading{margin:0;font-size:13px;line-height:20px;color:var(--dsw-alias-label-tertiary)}
.si-page-note{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-state-warn-label)}
`;

/** 样式标签的稳定标识：重复 apply 时靠它去重。 */
export const STYLESHEET_ID = 'dsh-session-webhook/styles.css';

/** 样式注入只需要 effect 这一个能力。 */
interface EffectContext {
    effect(callback: () => void | (() => void), label?: string): unknown;
}

/**
 * 在 document 上注入一次样式表。
 *
 * 样式是 document 级的：菜单行在弹层关闭时也要有样式，所以把 `<style>`
 * 放进弹层里会漏样式（UA 焦点环、没有间距和高度）。
 *
 * @param ctx 插件 context（只需要 `effect`）。
 */
export function installStyles(ctx: EffectContext): void {
    ctx.effect(() => {
        if (typeof document === 'undefined') return () => {};
        const tagId = STYLESHEET_ID;
        const existing = document.head.querySelector(
            `style[data-plugin-css=${JSON.stringify(tagId)}]`,
        );
        if (existing !== null) return () => {};
        const tag = document.createElement('style');
        tag.dataset.plugin = 'dsh-session-webhook';
        tag.dataset.pluginCss = tagId;
        tag.textContent = STYLES;
        document.head.appendChild(tag);
        return () => { tag.remove(); };
    }, 'session-webhook: stylesheet');
}
