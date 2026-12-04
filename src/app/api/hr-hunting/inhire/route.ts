import { NextResponse } from "next/server";
import { authorizeModule } from "@/lib/auth/moduleRequest";
import { writeAppAuditLog } from "@/lib/audit/appAudit";
import { z } from "zod";

export const runtime = "nodejs";
export const maxDuration = 60;
const actions = ["listar_vagas","consultar_candidatos","analisar_pipeline","exportar_candidatos"] as const;
const identifier = z.string().regex(/^[\w-]{1,100}$/);
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(v=>Number.isFinite(Date.parse(v)) && new Date(v).toISOString().slice(0,10)===v);
const input = z.object({action:z.enum(actions),jobId:identifier.nullish(),stageId:identifier.nullish(),dateFrom:date.nullish(),dateTo:date.nullish()}).strict();
const fail = (error:string,status:number) => NextResponse.json({error},{status,headers:{"Cache-Control":"no-store"}});
function scopeFor(email:string):string[] {
  try {
    const config:unknown=JSON.parse(process.env.HR_INHIRE_JOB_SCOPES_JSON || "{}");
    if (!config || typeof config!=="object" || Array.isArray(config) || !Object.prototype.hasOwnProperty.call(config,email)) return [];
    const result=z.array(identifier).max(1000).safeParse((config as Record<string,unknown>)[email]);
    return result.success ? [...new Set(result.data)] : [];
  } catch { return []; }
}
function safeSheetLink(value:unknown,kind:"sheet"|"xlsx") {
  if(typeof value!=="string") return undefined;
  try { const u=new URL(value); const match=u.pathname.match(/^\/spreadsheets\/d\/([A-Za-z0-9_-]+)\/(edit|export)$/);
    if(u.origin!=="https://docs.google.com"||!match||u.username||u.password||u.hash) return undefined;
    return kind==="sheet" ? "https://docs.google.com/spreadsheets/d/"+match[1]+"/edit" : "https://docs.google.com/spreadsheets/d/"+match[1]+"/export?format=xlsx";
  } catch { return undefined; }
}
export async function GET() {
  const access=await authorizeModule("hr.hunting");
  if(!access.ok) return fail(access.error,access.status);
  const email=access.user.email?.trim().toLowerCase();
  return NextResponse.json({configured:Boolean(process.env.N8N_HR_WEBHOOK_URL && process.env.N8N_HR_WEBHOOK_SECRET),authorized:Boolean(email && scopeFor(email).length)},{headers:{"Cache-Control":"no-store"}});
}
export async function POST(request:Request) {
  const access=await authorizeModule("hr.hunting");
  if(!access.ok) return fail(access.error,access.status);
  if(request.headers.get("origin")!==new URL(request.url).origin) return fail("Origem não autorizada.",403);
  if(!request.headers.get("content-type")?.startsWith("application/json")) return fail("Formato inválido.",415);
  const parsed=input.safeParse(await request.json().catch(()=>null));
  if(!parsed.success) return fail("Solicitação inválida.",400);
  const {action,jobId,stageId,dateFrom,dateTo}=parsed.data;
  if(dateFrom&&dateTo&&dateFrom>dateTo) return fail("Intervalo de datas inválido.",400);
  const email=access.user.email?.trim().toLowerCase();
  const allowedJobIds=email?scopeFor(email):[];
  if(!email||!allowedJobIds.length) return fail("Seu acesso ao InHire ainda não foi autorizado. Solicite ao administrador.",403);
  if(action!=="listar_vagas"&&(!jobId||!allowedJobIds.includes(jobId))) return fail("Selecione uma vaga autorizada.",403);
  const webhook=process.env.N8N_HR_WEBHOOK_URL,secret=process.env.N8N_HR_WEBHOOK_SECRET;
  if(!webhook||!secret||secret.length<32) return fail("Integração InHire ainda não configurada.",503);
  try {
    const url=new URL(webhook);
    if(url.protocol!=="https:"||url.username||url.password||url.hash||!url.pathname.startsWith("/webhook/")) return fail("Webhook de produção inválido.",503);
    await writeAppAuditLog({actor:access.user,moduleKey:"hr.hunting",action:"inhire."+action,entityType:"inhire-job",entityId:jobId||null,severity:"attention",retentionDays:30,metadata:{requested:true}});
    const r=await fetch(url,{method:"POST",redirect:"error",cache:"no-store",headers:{"Content-Type":"application/json","X-HR-Webhook-Secret":secret},body:JSON.stringify({recruiterId:access.user.id,recruiterEmail:email,allowedJobIds,action,jobId:jobId||null,stageId:stageId||null,dateFrom:dateFrom||null,dateTo:dateTo||null}),signal:AbortSignal.timeout(50000)});
    const data=await r.json().catch(()=>null);
    if(!r.ok||data?.ok!==true) return fail("A consulta ao InHire falhou. Confira a execução no n8n.",502);
    const sheet=safeSheetLink(data.spreadsheetUrl,"sheet");
    const xlsx=sheet&&safeSheetLink(data.xlsxUrl,"xlsx");
    const total=Number.isSafeInteger(data.total)&&data.total>=0?data.total:undefined;
    const jobList=data.vagas??data.jobs;
    const jobs=Array.isArray(jobList)?jobList.slice(0,100).flatMap((j:unknown)=>{
      if(!j||typeof j!=="object")return [];
      const x=j as Record<string,unknown>;const id=typeof x.id==="string"?x.id:typeof x.jobId==="string"?x.jobId:"";
      if(!allowedJobIds.includes(id))return [];
      return [{id,title:typeof x.title==="string"?x.title.slice(0,200):typeof x.nome==="string"?x.nome.slice(0,200):typeof x.name==="string"?x.name.slice(0,200):id}];
    }):[];
    const pipelineItems=Array.isArray(data.pipeline)?data.pipeline:data.pipeline&&typeof data.pipeline==="object"?Object.entries(data.pipeline).map(([stage,count])=>({stage,count})):[];
    const pipeline=pipelineItems.slice(0,100).flatMap((p:unknown)=>{
      if(!p||typeof p!=="object")return [];const x=p as Record<string,unknown>;return typeof x.stage==="string"&&typeof x.count==="number"&&Number.isSafeInteger(x.count)&&x.count>=0?[{stage:x.stage.slice(0,100),count:x.count}]:[];
    });
    if(action==="exportar_candidatos"&&!sheet) return fail("A exportação não retornou um link privado válido.",502);
    return NextResponse.json({ok:true,reply:action==="listar_vagas"?jobs.length+" vaga(s) disponível(is) nesta consulta.":action==="exportar_candidatos"?"Planilha gerada com acesso restrito.":total!==undefined?total+" candidatura(s) localizada(s).":"Consulta concluída.",jobs,pipeline,total,spreadsheetUrl:sheet,xlsxUrl:xlsx||undefined},{headers:{"Cache-Control":"no-store"}});
  } catch {return fail("Não foi possível concluir a consulta. Verifique a integração e as execuções do n8n.",502);}
}
