import {
  DISPLAY_PICKER_ARMED_MESSAGE,
  DISPLAY_PICKER_CANCEL_MESSAGE,
  DISPLAY_PICKER_LIMITS,
  DISPLAY_PICKER_MODE_MESSAGE,
  DISPLAY_PICKER_PICKED_MESSAGE,
  DISPLAY_PICKER_TAG_PATTERN,
} from '../../shared/contracts/session-displays.ts';
import type { DisplayReplyKind } from '../../shared/contracts/session-displays.ts';
import { fencedUntrusted, withoutControlCharacters } from '../../shared/lane-report-core.ts';
import { maskSecrets } from '../../shared/secret-patterns.ts';

const PICKER_SCRIPT_SOURCE = `<script>(function(dashboard,root){
if(root.__glimmervoidPicker)return;
root.__glimmervoidPicker=true;
var armedType=${JSON.stringify(DISPLAY_PICKER_ARMED_MESSAGE)};
var modeType=${JSON.stringify(DISPLAY_PICKER_MODE_MESSAGE)};
var pickedType=${JSON.stringify(DISPLAY_PICKER_PICKED_MESSAGE)};
var cancelType=${JSON.stringify(DISPLAY_PICKER_CANCEL_MESSAGE)};
var selectorMax=${DISPLAY_PICKER_LIMITS.selectorChars};
var snippetMax=${DISPLAY_PICKER_LIMITS.textSnippetChars};
var maxAncestors=10;
var stableAttrs=["data-testid","data-test-id","data-cy","data-qa","name","aria-label"];
var hashLike=/^(?:css|sc|emotion|tw|js)-[a-z0-9]{4,}$/i;
var suffixHash=/^[a-z0-9_-]*_[a-z0-9]{5,}$/i;
var hexRun=/[0-9a-f]{8,}/i;
var mixedLong=/^(?=.*[0-9])(?=.*[a-zA-Z])[A-Za-z0-9]{12,}$/;
var tagPattern=new RegExp(${JSON.stringify(DISPLAY_PICKER_TAG_PATTERN.source)});
var active=false,hovered=null,host=null,box=null,badge=null,cursorStyle=null;
function escapeCss(value){
  if(typeof CSS!=="undefined"&&typeof CSS.escape==="function")return CSS.escape(value);
  return String(value).replace(/[^a-zA-Z0-9_-]/g,function(ch){return "\\\\"+ch});
}
function isStableToken(token){
  if(!token||token.length>40)return false;
  if(/^[0-9]|[:[\\]/\\s]/.test(token))return false;
  if(hashLike.test(token)||suffixHash.test(token)||hexRun.test(token)||mixedLong.test(token))return false;
  return true;
}
function isUnique(selector){
  if(!selector||selector.length>selectorMax)return false;
  try{return document.querySelectorAll(selector).length===1}catch(_e){return false}
}
function uniqueIdSelector(el){
  if(!el.id||!isStableToken(el.id))return null;
  var sel="#"+escapeCss(el.id);
  return isUnique(sel)?sel:null;
}
function uniqueAttrSelector(el,tag){
  for(var i=0;i<stableAttrs.length;i++){
    var attr=stableAttrs[i],val=el.getAttribute(attr);
    if(!val)continue;
    var trimmed=val.trim();
    if(!trimmed||trimmed.length>60||/[\\r\\n]/.test(trimmed))continue;
    var quoted=JSON.stringify(trimmed);
    var bare="["+attr+"="+quoted+"]";
    if(isUnique(bare))return bare;
    var qualified=tag+bare;
    if(isUnique(qualified))return qualified;
  }
  return null;
}
function segmentOf(el){
  var tag=String(el.tagName||"div").toLowerCase();
  var classes=[];
  if(el.classList){
    for(var i=0;i<el.classList.length&&classes.length<2;i++){
      var cls=el.classList[i];
      if(isStableToken(cls))classes.push("."+escapeCss(cls));
    }
  }
  var seg=tag+classes.join("");
  var parent=el.parentElement;
  if(!parent)return seg;
  var sameTag=0,index=0;
  for(var j=0;j<parent.children.length;j++){
    var sibling=parent.children[j];
    if(sibling.tagName!==el.tagName)continue;
    sameTag+=1;
    if(sibling===el)index=sameTag;
  }
  return sameTag>1&&index>0?seg+":nth-of-type("+index+")":seg;
}
function trimToLimit(parts){
  var joined=parts.join(" > ");
  if(joined.length<=selectorMax)return joined;
  var copy=parts.slice();
  while(copy.length>1&&copy.join(" > ").length>selectorMax)copy.shift();
  return copy.join(" > ").slice(0,selectorMax);
}
function buildSelector(target){
  var parts=[],node=target;
  for(var depth=0;depth<maxAncestors&&node&&node.nodeType===1;depth++){
    var tag=String(node.tagName||"").toLowerCase();
    if(tag==="html"||tag==="body")break;
    var anchor=uniqueIdSelector(node)||uniqueAttrSelector(node,tag);
    if(anchor){
      parts.unshift(anchor);
      if(isUnique(parts.join(" > ")))return trimToLimit(parts);
    }
    if(!anchor){
      parts.unshift(segmentOf(node));
      if(isUnique(parts.join(" > ")))return trimToLimit(parts);
    }
    node=node.parentElement;
  }
  if(parts.length===0)parts.push(String(target.tagName||"body").toLowerCase());
  return trimToLimit(parts);
}
function snippetOf(target){
  var raw=typeof target.innerText==="string"?target.innerText:(target.textContent||"");
  return raw.replace(/[\\u0000-\\u0008\\u000b\\u000c\\u000e-\\u001f\\u007f-\\u009f]+/g,"").replace(/\\r\\n?/g,"\\n").replace(/[ \\t]+/g," ").trim().slice(0,snippetMax);
}
function safeTagOf(target){
  var tag=String(target.tagName||"div").toLowerCase();
  return tagPattern.test(tag)?tag:"div";
}
function ensureOverlay(){
  if(host)return;
  host=document.createElement("div");
  host.setAttribute("data-glimmervoid-picker-ui","1");
  host.style.cssText="position:fixed;inset:0;pointer-events:none;z-index:2147483647;";
  var shadow=host.attachShadow({mode:"closed"});
  box=document.createElement("div");
  box.style.cssText="position:fixed;display:none;box-sizing:border-box;border:2px solid var(--glimmervoid-accent,#a78bfa);background:rgba(167,139,250,0.14);border-radius:3px;pointer-events:none;";
  badge=document.createElement("div");
  badge.style.cssText="position:fixed;display:none;max-width:320px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;padding:2px 6px;border-radius:3px;background:#15131b;color:#f0edf7;border:1px solid var(--glimmervoid-accent,#a78bfa);font:11px/1.3 ui-monospace,SFMono-Regular,Menlo,monospace;pointer-events:none;";
  shadow.append(box,badge);
  root.append(host);
  cursorStyle=document.createElement("style");
  cursorStyle.setAttribute("data-glimmervoid-picker-ui","1");
  cursorStyle.textContent="*{cursor:crosshair!important}";
  (document.head||root).append(cursorStyle);
}
function clearOverlay(){
  hovered=null;
  if(host){host.remove();host=null;box=null;badge=null}
  if(cursorStyle){cursorStyle.remove();cursorStyle=null}
}
function paintHover(target){
  if(!active||!target||target===host||target===root||target.hasAttribute&&target.hasAttribute("data-glimmervoid-picker-ui")){
    if(box)box.style.display="none";
    if(badge)badge.style.display="none";
    return;
  }
  ensureOverlay();
  var rect=target.getBoundingClientRect();
  if(rect.width<=0&&rect.height<=0){
    box.style.display="none";
    badge.style.display="none";
    return;
  }
  box.style.display="block";
  box.style.left=rect.left+"px";
  box.style.top=rect.top+"px";
  box.style.width=rect.width+"px";
  box.style.height=rect.height+"px";
  badge.textContent=buildSelector(target);
  badge.style.display="block";
  var badgeTop=rect.top>=24?rect.top-22:Math.min(innerHeight-22,rect.bottom+4);
  badge.style.left=Math.max(4,Math.min(innerWidth-120,rect.left))+"px";
  badge.style.top=Math.max(4,badgeTop)+"px";
}
function elementAt(x,y){
  var el=document.elementFromPoint(x,y);
  if(!el||el===host||el.hasAttribute("data-glimmervoid-picker-ui"))return null;
  return el;
}
function setActive(next){
  if(active===next)return;
  active=next;
  if(active){ensureOverlay();return}
  clearOverlay();
}
function onMove(event){
  if(!active)return;
  hovered=elementAt(event.clientX,event.clientY);
  paintHover(hovered);
}
function swallow(event){
  if(!active)return;
  event.preventDefault();
  event.stopPropagation();
}
function onClick(event){
  if(!active)return;
  event.preventDefault();
  event.stopPropagation();
  var target=elementAt(event.clientX,event.clientY)||(event.target&&event.target.nodeType===1?event.target:hovered);
  if(!target)return;
  setActive(false);
  var snippet=snippetOf(target);
  var payload={type:pickedType,selector:buildSelector(target),tag:safeTagOf(target)};
  if(snippet)payload.textSnippet=snippet;
  dashboard.postMessage(payload,"*");
}
function onKeyDown(event){
  if(!active||event.key!=="Escape")return;
  event.preventDefault();
  event.stopPropagation();
  setActive(false);
  dashboard.postMessage({type:cancelType},"*");
}
function onViewportChange(){
  if(!active||!hovered||!hovered.isConnected)return;
  paintHover(hovered);
}
addEventListener("pointermove",onMove,true);
addEventListener("mousemove",onMove,true);
addEventListener("pointerdown",swallow,true);
addEventListener("mousedown",swallow,true);
addEventListener("mouseup",swallow,true);
addEventListener("click",onClick,true);
addEventListener("keydown",onKeyDown,true);
addEventListener("scroll",onViewportChange,true);
addEventListener("resize",onViewportChange);
addEventListener("message",function(event){
  var data=event.data;
  if(event.source!==dashboard||!data||data.type!==modeType)return;
  setActive(data.active===true);
  if(data.active===true)dashboard.postMessage({type:armedType},"*");
});
})(parent,document.documentElement)</script>`.replaceAll('\n', '');

export const DISPLAY_ELEMENT_PICKER_SCRIPT: Buffer = Buffer.from(PICKER_SCRIPT_SOURCE);

interface DisplayElementPickDeliveryInput {
  selector: string;
  tag: string;
  textSnippet?: string;
  note?: string;
  submit: boolean;
  deliveredSecretValues?: readonly string[];
}

const C0_C1_NON_NEWLINE_CONTROLS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g;

function stripDisallowedControls(value: string): string {
  return value.replace(C0_C1_NON_NEWLINE_CONTROLS, '');
}

function maskAndFlattenUntrusted(value: string, maxChars: number, deliveredSecretValues: readonly string[]): string {
  const masked = maskSecrets(stripDisallowedControls(value), deliveredSecretValues);
  return withoutControlCharacters(masked).replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, maxChars);
}

function cleanOperatorNote(note: string | undefined): string {
  if (note === undefined) return '';
  return withoutControlCharacters(stripDisallowedControls(note)).replace(/\r\n?/g, '\n').trim().slice(0, DISPLAY_PICKER_LIMITS.noteChars);
}

export function formatPickedElementDelivery(input: DisplayElementPickDeliveryInput): string {
  const deliveredValues = input.deliveredSecretValues ?? [];
  const selector = maskAndFlattenUntrusted(input.selector, DISPLAY_PICKER_LIMITS.selectorChars, deliveredValues);
  const tag = maskAndFlattenUntrusted(input.tag, DISPLAY_PICKER_LIMITS.tagChars, []).toLowerCase();
  const textSnippet = input.textSnippet === undefined
    ? ''
    : maskAndFlattenUntrusted(input.textSnippet, DISPLAY_PICKER_LIMITS.textSnippetChars, deliveredValues);
  const lines = [`selector: ${selector}`, `tag: ${tag}`];
  if (textSnippet.length > 0) lines.push(`text: ${textSnippet}`);
  const body = lines.join('\n');
  const fenced = fencedUntrusted('picked-element', body, body.length);
  const note = cleanOperatorNote(input.note);
  if (note.length > 0) return `Picked element from Display:\n${fenced}\n\n${note}`;
  if (!input.submit) return `Picked element from Display:\n${fenced}\n`;
  return `Picked element from Display:\n${fenced}`;
}

interface DisplayReplyDeliveryInput {
  kind: DisplayReplyKind;
  index?: number;
  label?: string;
  note?: string;
  deliveredSecretValues?: readonly string[];
}

const DISPLAY_REPLY_LABEL_MAX_CHARS = 80;

const DISPLAY_REPLY_COACHING_BY_KIND = Object.freeze({
  neither: 'Display reply (neither): None of these options work. Propose a different direction.',
  diagnose: 'Display reply (diagnose): I dislike this direction and cannot say why. Show 3 to 5 side-by-side compare pairs in Display, each varying one dimension in opposite directions (layout, density, color, typography, motion, copy tone), naming the dimension in each label.',
  pivot: 'Display reply (pivot): Leave this local minimum. Drop visual polish and zoom out to rough structural alternatives with a different layout or interaction metaphor.',
});

function formatReplyHeadline(input: DisplayReplyDeliveryInput, deliveredValues: readonly string[]): string {
  const cleanLabel = input.label === undefined ? '' : maskAndFlattenUntrusted(input.label, DISPLAY_REPLY_LABEL_MAX_CHARS, deliveredValues);
  switch (input.kind) {
    case 'choice': {
      const prefix = input.index === undefined ? 'Display reply (choice)' : `Display reply (choice ${input.index})`;
      return cleanLabel.length > 0 ? `${prefix}: ${cleanLabel}` : prefix;
    }
    case 'compare':
      return cleanLabel.length > 0 ? `Display reply (compare): Prefer ${cleanLabel}` : 'Display reply (compare)';
    case 'neither':
      return DISPLAY_REPLY_COACHING_BY_KIND.neither;
    case 'diagnose':
      return DISPLAY_REPLY_COACHING_BY_KIND.diagnose;
    case 'pivot':
      return DISPLAY_REPLY_COACHING_BY_KIND.pivot;
  }
}

export function formatDisplayReplyDelivery(input: DisplayReplyDeliveryInput): string {
  const deliveredValues = input.deliveredSecretValues ?? [];
  const headline = formatReplyHeadline(input, deliveredValues);
  const note = cleanOperatorNote(input.note);
  if (note.length > 0) return `${headline}\n\n${note}`;
  return headline;
}
