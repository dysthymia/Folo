// 本地发布只复制单个 index.js。内嵌线程入口可让源码、测试与打包服务使用完全相同的实现。
export const articleRecordWorkerSource = String.raw`
const { parentPort, workerData } = process.getBuiltinModule('node:worker_threads')
const { DatabaseSync } = process.getBuiltinModule('node:sqlite')
const fs = process.getBuiltinModule('node:fs')
const ttl = 30 * 86400000
let db
let retryOpenAt = 0

function cleanup() {
  db.prepare('delete from batches where recorded_at < ?').run(Date.now() - ttl)
}

function openDatabase() {
  if (db) return
  if (Date.now() < retryOpenAt) throw Error()
  try {
    if (workerData.path !== ':memory:') {
      // 只创建用户可读写的文件，拒绝跟随已有的符号链接。
      const fd = fs.openSync(workerData.path, fs.constants.O_CREAT | fs.constants.O_NOFOLLOW | fs.constants.O_RDWR, 0o600)
      fs.closeSync(fd)
    }
    db = new DatabaseSync(workerData.path, {timeout: 30})
    const appId = db.prepare('pragma application_id').get().application_id
    const empty = !db.prepare("select 1 from sqlite_schema limit 1").get()
    if (appId !== 0x46415231 && !(appId === 0 && empty)) throw Error()
    db.exec(workerData.schema)
    cleanup()
  } catch {
    if (db) db.close()
    db = undefined
    retryOpenAt = Date.now() + 30000
    throw Error()
  }
}

function append(message) {
  const {owner, body, refs} = message
  const size = Buffer.byteLength(body) + refs.reduce((n, ref) => n + Buffer.byteLength(ref.payload) + 256, 0)
  const recordId = db.prepare('insert into batches(recorded_at,payload,bytes) values(?,?,?)').run(Date.now(), body, size).lastInsertRowid
  const insert = db.prepare('insert or ignore into refs(batch_id,owner,source,article,url_hash,payload) values(?,?,?,?,?,?)')
  for (const ref of refs) insert.run(recordId, owner, ref.sourceKey, ref.id, ref.urlHash, ref.payload)
}

function write(records) {
  openDatabase()
  db.exec('begin immediate')
  try {
    for (const record of records) append(record)
    // 容量高水位用少量最旧批次回收，避免扫描所有正文或复制每篇的供应商返回。
    const totals = db.prepare('select * from totals').get()
    if (totals.rows > 10000 || totals.bytes > 24 * 1024 * 1024) {
      const rows = Math.max(1, totals.rows - 9900)
      const bytes = Math.max(0, totals.bytes - 23 * 1024 * 1024)
      const cutoff = db.prepare('select id from (select id, row_number() over(order by id) as n, sum(bytes) over(order by id) as used from batches) where n>=? and used>=? order by id limit 1').get(rows, bytes)
      if (cutoff) db.prepare('delete from batches where id <= ?').run(cutoff.id)
    }
    db.exec('commit')
  } catch {
    db.exec('rollback')
    throw Error()
  }
}

function read(reader, message) {
  const sql = 'select b.id, b.recorded_at, b.payload, r.payload as ref from refs r join batches b on b.id=r.batch_id where r.owner=? and r.source=? and r.article=? and b.recorded_at>=? order by b.id desc limit 100'
  return reader.prepare(sql).all(message.owner, message.sourceKey, message.id, Date.now() - ttl)
    .map(row => ({...JSON.parse(row.payload), recordId: row.id, recordedAt: row.recorded_at, ref: JSON.parse(row.ref)}))
}

function find(reader, message) {
  const clauses = ['r.owner=?', 'b.recorded_at>=?']
  const values = [message.owner,Date.now() - ttl]
  for (const [col, key] of [['article','id'],['source','sourceKey'],['url_hash','urlHash']]) {
    if (message[key]) { clauses.push('r.' + col + '=?'); values.push(message[key]) }
  }
  // 单一 max(batch_id) 聚合对应同一行的 payload；同链接不同来源/条目各占一行。
  const sql = 'select r.payload,max(r.batch_id) as latest from refs r join batches b on b.id=r.batch_id where ' + clauses.join(' and ') + ' group by r.source,r.article order by latest desc limit 100'
  return reader.prepare(sql).all(...values).map(row => JSON.parse(row.payload))
}

function query(message) {
  const lookup = message.op === 'read' ? read : find
  if (workerData.path === ':memory:') return db ? lookup(db, message) : []
  // 每次读取独立打开只读连接，绝不新建文件、创建表或清理过期数据。其余进程写入/换库后下次可见。
  const stat = fs.lstatSync(workerData.path, {throwIfNoEntry: false})
  if (!stat) return []
  if (!stat.isFile()) throw Error()
  const reader = new DatabaseSync(workerData.path, {readOnly: true, timeout: 30})
  try {
    reader.exec('pragma query_only=on')
    if (reader.prepare('pragma application_id').get().application_id !== 0x46415231) throw Error()
    return lookup(reader, message)
  } finally { reader.close() }
}

setInterval(() => { try { if (db) cleanup() } catch {} }, 3600000).unref()
parentPort.on('message', message => {
  try {
    if (message.op === 'close') {
      if (db) db.close()
      parentPort.postMessage({op:'close',ok:true})
      parentPort.close()
      return
    }
    const result = message.op === 'record' ? write(message.records) : query(message)
    parentPort.postMessage({op:message.op,seq:message.seq,seqs:message.records?.map(r => r.seq),ok:true,result})
  } catch {
    // 错误只通过计数和通用失败回执传播，SQLite 错误可能包含用户路径及参数。
    parentPort.postMessage({op:message.op,seq:message.seq,seqs:message.records?.map(r => r.seq),ok:false})
  }
})
`

export const articleRecordSchema = `
  pragma application_id=1178686001;
  pragma foreign_keys=on;
  pragma secure_delete=on;
  pragma max_page_count=16384;
  create table if not exists batches (
    id integer primary key autoincrement, recorded_at integer not null, payload text not null, bytes integer not null
  );
  create index if not exists batches_time on batches(recorded_at);
  create table if not exists refs (
    batch_id integer not null references batches(id) on delete cascade,
    owner text not null, source text not null, article text not null, url_hash text, payload text not null,
    primary key(batch_id,source,article)
  ) without rowid;
  create index if not exists refs_owner_entry on refs(owner,source,article,batch_id desc);
  create index if not exists refs_owner_article on refs(owner,article);
  create index if not exists refs_owner_url on refs(owner,url_hash) where url_hash is not null;
  create table if not exists totals (singleton integer primary key check(singleton=1),rows integer not null,bytes integer not null);
  insert or ignore into totals values (1,0,0);
  create trigger if not exists batch_add after insert on batches begin
    update totals set rows=rows+1, bytes=bytes+new.bytes where singleton=1;
  end;
  create trigger if not exists batch_remove after delete on batches begin
    update totals set rows=rows-1, bytes=bytes-old.bytes where singleton=1;
  end;
`
