#!/usr/bin/env bash
# MJS 通过 stdin 追加参数和入口。远端只执行一套 Bash 部署流程。
set -euo pipefail
umask 077
export LC_ALL=C PATH="$PATH:/usr/sbin:/sbin" UNZIP='' UNZIPOPT='' ZIPINFO='' ZIPINFOOPT=''
root=/winning/app
error='系统操作失败，请检查执行阶段、工具和权限'
fail() { error=$1; exit 1; }
blocked() {
  printf '{"id":"%s","status":"BLOCKED","error":"%s"}\n' "$id" "$error"
  exit 0
}
directory() {
  [[ -d $1 && $(realpath -e -- "$1") == "$1" ]] || fail '目录缺失或指向其他路径'
}
room() {
  local free
  free=$(df -Pk "$root" | awk 'END{print $4}')
  (( free * 1024 > $1 + 268435456 )) || fail '可用磁盘空间不足'
}
read_record() {
  if [[ -f $1 && ! -L $1 ]]; then cat "$1"
  elif [[ ! -e $1 && ! -L $1 ]]; then printf null
  else fail '部署记录异常'; fi
}

# 保持原指纹格式 [相对路径,字节数,文件模式] + 内容，按目录深度优先遍历。
hash_tree() {
  local file rel mode bytes links
  for file in "$1"/*; do
    [[ ! -L $file ]] || exit 1
    if [[ -d $file ]]; then hash_tree "$file" || exit 1; continue; fi
    [[ -f $file ]] || exit 1
    read -r links mode bytes < <(stat -c '%h %f %s' "$file") || exit 1
    [[ $links == 1 ]] || exit 1
    rel=${file#"$tree"/}
    [[ ! $rel =~ [[:cntrl:]] ]] || exit 1
    rel=${rel//\\/\\\\}
    rel=${rel//\"/\\\"}
    printf '["%s",%s,%s]' "$rel" "$bytes" "$((16#$mode))"
    cat "$file" || exit 1
  done
}

# 可选加速。按 LC_ALL=C 的字节顺序遍历，流式读取大 JAR。
node_hash() {
  node - "$1" <<'NODE'
const fs = require('fs'), hash = require('crypto').createHash('sha256');
const root = process.argv[2], chunk = Buffer.allocUnsafe(128 * 1024);
function walk(prefix) {
  for (const name of fs.readdirSync(root + '/' + prefix, { encoding: 'buffer' }).sort(Buffer.compare)) {
    const rel = prefix + name, path = root + '/' + rel;
    if (!Buffer.from(String(name)).equals(name) || /[\x00-\x1f\x7f]/.test(rel)) throw Error('invalid path');
    const stat = fs.lstatSync(path);
    if (stat.isDirectory()) { walk(rel + '/'); continue; }
    if (!stat.isFile() || stat.nlink !== 1) throw Error('invalid file');
    hash.update(JSON.stringify([rel, stat.size, stat.mode]));
    const fd = fs.openSync(path, 'r');
    let n;
    while ((n = fs.readSync(fd, chunk, 0, chunk.length, null))) hash.update(chunk.subarray(0, n));
    fs.closeSync(fd);
  }
}
walk('');
console.log(hash.digest('hex'));
NODE
}
shell_hash() { hash_tree "$1" | sha256sum; }

# Frame 启动器在扫描 JAR 前要求 patch 目录存在。仅在暂存区补建，
# 预演、备份和运行目录只校验，避免把不能恢复的版本作为回滚基线。
check_launcher() {
  [[ $module == winning-dps-df-frame ]] || return 0
  local patch=$1/patch
  if [[ $2 == prepare && ! -e $patch && ! -L $patch ]]; then
    mkdir -m 755 -- "$patch" || fail '暂存区无法创建 boot/patch'
  fi
  [[ -d $patch && ! -L $patch && -r $patch && -x $patch ]] || fail '启动器要求可读、可进入的真实 boot/patch 目录'
}

fingerprint() {
  local tree=$1 file key='' count=0
  directory "$tree"
  check_launcher "$tree" inspect
  if [[ $web ]]; then key=$tree/index.html; count=1
  else
    for file in "$tree"/**/*.jar; do
      if [[ ${file##*/} =~ $jar_pattern ]]; then key=$file; ((count+=1)); fi
    done
  fi
  [[ $count == 1 && -f $key && -s $key && ! -L $key ]] || fail '缺少非空 index.html 或无法唯一识别目标业务 jar'
  main_file=${key##*/}
  digest=$("$hash_impl" "$tree") || fail '程序目录含链接、特殊文件或无法读取'
  digest=${digest%% *}
  [[ $digest =~ ^[0-9a-f]{64}$ ]] || fail '程序指纹无效'
  if [[ ! $web && $2 == verify ]]; then timeout 120 unzip -tqq "$key" >/dev/null || fail '主 JAR unzip -tqq 失败'; fi
}

# 同时核实 Java 启动位置和监听进程，不能将 ss 查询失败判为停机。
running() {
  local proc arg listeners line found
  local -a args pids=()
  pid=''
  for proc in /proc/[0-9]*; do
    [[ -r $proc/cmdline ]] || continue
    args=()
    while IFS= read -r -d '' arg; do args+=("$arg"); done <"$proc/cmdline" 2>/dev/null || continue
    [[ ${args[0]:-} == java || ${args[0]:-} == */java ]] || continue
    found=''
    for arg in "${args[@]}"; do [[ $arg != *"$home/"* ]] || found=1; done
    if [[ $found || $(readlink "$proc/cwd") == "$home" ]]; then pids+=("${proc##*/}"); fi
  done
  listeners=$("$ss_bin" -H -ltnp "sport = :$port") || return 1
  if [[ ${#pids[@]} == 0 && ! $listeners ]]; then return 0; fi
  [[ ${#pids[@]} == 1 ]] || return 1
  pid=${pids[0]}
  if [[ ! $listeners ]]; then [[ $1 == starting ]]; return; fi
  while IFS= read -r line; do
    [[ $line == *"pid=$pid,"* ]] || return 1
    line=${line//pid="$pid",/}
    [[ $line != *pid=* ]] || return 1
  done <<< "$listeners"
}

inspect() {
  local work=$root path name dev last=null process=null
  directory "$home"
  directory "$live"
  for path in "$root/.deploy" "$base"; do
    if [[ -e $path || -L $path ]]; then directory "$path"; work=$path; fi
  done
  [[ -w $home && -w $work && -w $root ]] || fail '工作区或实例目录不可写'
  dev=$(stat -c %d "$home")
  [[ $(stat -c %d "$work") == "$dev" && $(stat -c %d "$live") == "$dev" ]] || fail '工作区和线上目录必须位于同一文件系统'
  [[ $(read_record "$current") == "$current_json" ]] || fail '部署记录已变化，请重新预演'
  pid=''
  if [[ ! $web ]]; then
    for name in startup.sh stop.sh run.sh; do
      [[ -f $home/$name && -r $home/$name && ! -L $home/$name ]] || fail '启停脚本无效'
    done
    running strict || fail 'ss 查询失败或 Java 实例与监听端口不一致'
  fi
  fingerprint "$live" inspect
  [[ ! $old_hash || $digest == "$old_hash" ]] || fail '线上内容与当前部署记录不符，请先核实手工变更'
  if [[ $previous ]]; then last="\"$previous\""; fi
  if [[ $pid ]]; then process="\"$pid\""; fi
  snapshot=$(printf '{"status":"READY","path":"%s","previous":%s,"pid":%s,"fingerprint":"%s","mainFile":"%s"}' \
    "$live" "$last" "$process" "$digest" "$main_file")
  if [[ $module == winning-dps-df-frame ]]; then
    snapshot="${snapshot%\}},\"patchDirectory\":\"boot/patch\"}"
  fi
}

# curl 是 Bash 的直接子进程。仅通过 stdin 传 URL，所有请求共用截止时间。
cancel_downloads() {
  local job
  for job in $(jobs -pr); do kill "$job" 2>/dev/null || :; done
  wait || :
}
fetch_part() {
  local out=$1 range=$2 max=$3 remaining=$((deadline-SECONDS))
  local -a opts=(-g)
  ((remaining > 0)) || fail '下载超时'
  if [[ $range ]]; then opts+=(--range "$range"); fi
  if [[ $etag ]]; then opts+=(-H "If-Match: $etag"); fi
  curl -q -fsS --config - --connect-timeout 20 \
    --speed-limit 1024 --speed-time 90 --max-time "$remaining" --max-filesize "$max" \
    -D "$out.headers" -o "$out" -w '%{http_code}' "${opts[@]}" <<<"url = \"$url\"" > "$out.code" &
}
# 只接受最终响应中唯一的指定头。
header() {
  awk -v key="$2:" '
    /^HTTP\// {n=0}
    tolower($1)==key {sub(/^[^:]+:[ \t]*/, ""); sub(/[ \t\r]+$/, ""); value=$0; n++}
    END {if(n==1) print value}
  ' "$1.headers"
}
valid_part() {
  [[ $(<"$1.code") == 206 && $(stat -c %s "$1") == "$(($3-$2+1))" &&
     $(header "$1" content-range) == "bytes $2-$3/$size" &&
     ( ! $etag || $(header "$1" etag) == "$etag" ) ]]
}
segments() {
  local i start end out pending=$parts
  local -a pids=() retried=()
  # Bash 4.0 没有 wait -n。仅轮询最多 16 个 curl，避免慢段阻塞失败检测。
  while ((pending)); do
    for ((i=0;i<parts;i++)); do
      start=$((size*i/parts)); end=$((size*(i+1)/parts-1))
      out=$dir/part.$i
      if [[ ${pids[i]:-} ]]; then
        [[ ${pids[i]} != done ]] || continue
        if kill -0 "${pids[i]}" 2>/dev/null; then continue; fi
        if wait "${pids[i]}" && valid_part "$out" "$start" "$end"; then
          pids[i]=done
          pending=$((pending-1))
          continue
        fi
        [[ $(<"$out.code") != 412 ]] || fail '制品版本已变化'
        [[ ! ${retried[i]:-} ]] || fail '分段下载失败、超时或 Content-Range / ETag 不匹配'
        retried[i]=1
      fi
      fetch_part "$out" "$start-$end" "$((end-start+1))"
      pids[i]=$!
    done
    if ((pending)); then sleep 0.1; fi
  done
}
download() {
  local tmp=$dir/artifact.zip.downloading deadline=$((SECONDS+limit)) rc=0 i etag='' probe=$dir/probe
  if [[ $upload ]]; then
    [[ -f $upload/artifact.zip && ! -L $upload/artifact.zip ]] || fail '上传文件异常'
    cp "$upload/artifact.zip" "$tmp"
  else
    if ((parts > 1 && size >= parts)); then
      fetch_part "$probe" 0-0 1
      wait "$!" || rc=$?
      case "$(<"$probe.code")" in
        206)
          ((rc == 0)) && valid_part "$probe" 0 0 || fail 'Range 探测失败或 Content-Range 不匹配'
          etag=$(header "$probe" etag)
          if [[ ! $etag =~ ^\"[!#-~]*\"$ ]]; then etag=''; fi
          # MD5 仍用于传输校验，不能单独作为分段的版本依据。
          if [[ ! $sha && ! $etag ]]; then parts=1; fi ;;
        200|416) parts=1 ;;
        *) fail '制品源不可用或 Range 探测失败' ;;
      esac
    else parts=1; fi
    if ((parts == 1)); then
      fetch_part "$tmp" '' "$size"
      wait "$!" || fail '单连接下载失败或超时'
      [[ $(<"$tmp.code") == 200 ]] || fail '单连接下载响应异常'
    else
      room "$((size*2))"
      segments
      for ((i=0;i<parts;i++)); do cat "$dir/part.$i" >> "$tmp"; rm "$dir/part.$i"; done
    fi
  fi
  [[ $(stat -c %s "$tmp") == "$size" ]] || fail '下载字节数不符'
  if [[ $sha ]]; then [[ $(sha256sum "$tmp") == "$sha "* ]] || fail 'sha256 校验失败'; fi
  if [[ $md5 ]]; then [[ $(md5sum "$tmp") == "$md5 "* ]] || fail 'md5 校验失败'; fi
  mv "$tmp" "$zip"
}

unpack() {
  local bytes file parent
  local -A roots=()
  timeout 60 unzip -Z -1 "$zip" > "$dir/names"
  timeout 60 unzip -Z -l "$zip" > "$dir/list"
  bytes=$(awk '
    NR==FNR {
      if ($0 ~ /[[:cntrl:]\\:]/ || $0 ~ /(^|\/)\.\.?($|\/)|^\/|\/\// || seen[$0]++) exit 1
      names[++n]=$0
      next
    }
    FNR==2 {if ($NF!=n || !n) exit 1}
    FNR>=3 && FNR<=n+2 {
      name=names[FNR-2]
      if ($1 !~ /^[-d]/ || $4 !~ /^[0-9]+$/ || substr($0,length($0)-length(name))!=" " name) exit 1
      total+=$4
    }
    END {if (FNR!=n+3) exit 1; printf "%.0f",total}
  ' "$dir/names" "$dir/list") || fail 'ZIP 含危险路径、链接、重复项或目录异常'
  room "$bytes"
  timeout 300 unzip -tqq "$zip" >/dev/null || fail 'ZIP 完整性检查失败'
  mkdir "$staging"
  (umask 022; timeout 300 unzip -qq -n "$zip" -d "$staging") >/dev/null || fail '解压失败'
  [[ $(find "$staging" ! -type d ! -type f -print -quit) == '' ]] || fail '解压后含特殊文件'
  [[ $(find "$staging" -type f -printf '%s\n' | awk '{s+=$1}END{printf "%.0f",s}') == "$bytes" ]] || fail '解压后文件总大小不符'
  for file in "$staging"/**/*; do
    [[ -f $file ]] || continue
    parent=${file%/*}
    while [[ $parent != "$staging" ]]; do
      if [[ $web && ${parent##*/} == webui-* || ! $web && ${parent##*/} == boot ]]; then
        roots["$parent"]=1
        source_dir=$parent
      fi
      parent=${parent%/*}
    done
  done
  [[ ${#roots[@]} == 1 && ${source_dir##*/} == "${web:-boot}" ]] || fail '包内程序目录不唯一或与目标不匹配'
}

stop_service() {
  local wanted=$1 i
  running starting && [[ $pid == "$wanted" ]] || fail '停止前实例 PID 已发生变化'
  (cd "$home" && timeout 60 sh stop.sh) >/dev/null 2>&1 || fail 'stop.sh 失败'
  for ((i=0;i<30;i++)); do
    if [[ ! -e /proc/$wanted ]] && running strict && [[ ! $pid ]]; then return; fi
    sleep 1
  done
  fail '旧进程或端口未释放'
}

declare -A log_sizes=()
# 匹配异常类型及真实启动失败标志，避免把 Ehcache 的风险提示和 JVM 参数当作 OOM。
fatal_lines() {
  grep -E 'APPLICATION FAILED TO START|Exception in thread "main"|(^|[[:space:]])FATAL([[:space:]]|$)|(^|Caused by: |Exception in thread "[^"]+" |[[:space:]]ERROR[[:space:]].*)[[:space:]]*((java[.]lang[.])?OutOfMemoryError|(java[.]net[.])?BindException)(:|$)' >/dev/null
}

logs() {
  local file key offset bytes
  log_count=0
  for file in "$home"/{logs,ms_logs}/*.{log,out} "/winning/log/$port-$port/logs"/*.{log,out} "${startup_log:-}"; do
    [[ -f $file ]] || continue
    ((log_count+=1))
    key=$(stat -Lc '%d-%i' "$file")
    bytes=$(stat -Lc %s "$file")
    if [[ $1 == baseline ]]; then log_sizes[$key]=$bytes; continue; fi
    offset=${log_sizes[$key]:-0}
    if ((bytes < offset)); then offset=0; fi
    if tail -c "+$((offset+1))" "$file" | tail -c 1048576 | fatal_lines; then
      fail '启动日志含致命错误'
    fi
  done
}
start_service() {
  startup_log="$dir/${1:-startup}.log"
  : > "$startup_log"
  logs baseline
  # 现场 startup.sh 会 source run.sh，后者内部重定向到 /dev/null。
  # 保留单独的文件描述符，只在本次启动子进程中接管 java 输出。达到
  # 1 MiB 后继续消费并丢弃，避免 SIGPIPE 或长期占用 SSH 输出通道。
  (
    cd "$home" || exit 1
    exec </dev/null >/dev/null 2>&1
    timeout 60 bash -c '
      java() { command java "$@" >&3 2>&1 3>&-; }
      . ./startup.sh
    ' ./startup.sh 3> >(head -c 1048576 > "$startup_log"; cat >/dev/null) >&3 2>&1
  ) || fail 'startup.sh 失败，请检查部署目录中的启动日志'
}
check_site() {
  local file path code
  checked=0
  for file in "$live/index.html" "$live"/**/*.{js,css}; do
    path=${file#"$live"/}
    [[ $path =~ ^[a-zA-Z0-9_./@~-]+$ ]] || return 1
    code=$(curl -q -fsS -g --max-time 5 -H 'Cache-Control: no-store' -o "$dir/http" -w '%{http_code}' \
      "http://172.17.1.96:8888/$web/$path") || return 1
    [[ $code == 200 ]] && cmp -s "$dir/http" "$file" || return 1
    ((checked+=1))
    if ((checked == 2)); then break; fi
  done
}
health() {
  local i last='' consecutive=0 tries=60
  if [[ $web ]]; then tries=6
  elif [[ ! $was_pid ]]; then
    running strict && [[ ! $pid ]] || fail '原停机实例被意外启动'
    health_json='{"stopped":true}'
    return
  fi
  for ((i=0;i<tries;i++)); do
    sleep 2
    if [[ $web ]]; then
      check_site || { consecutive=0; continue; }
      health_json="{\"pid\":null,\"http\":true,\"checkedFiles\":$checked,\"consecutive\":3}"
    else
      logs check
      running strict && [[ $pid ]] || { consecutive=0; continue; }
      if [[ $pid != "$last" ]]; then last=$pid; consecutive=0; fi
      health_json="{\"pid\":\"$pid\",\"http\":false,\"logFiles\":$log_count,\"consecutive\":3}"
    fi
    ((consecutive+=1))
    if ((consecutive == 3)); then return; fi
  done
  fail '健康检查超时'
}

now() { date -u +%FT%T.%3NZ; }
save() {
  printf '%s' "$2" > "$1.tmp" || return 1
  mv -fT "$1.tmp" "$1"
}
record() {
  local fields
  fields="\"id\":\"$id\",\"action\":\"$action\",\"target\":\"$target\",\"environment\":\"96\""
  fields+=",\"before\":$before,\"artifact\":$artifact,\"previousArtifact\":$old_artifact"
  fields+=",\"started\":\"$started\",\"phase\":\"$phase\",\"status\":\"$status\""
  if [[ $original ]]; then fields+=",\"original\":\"$original\""; fi
  if [[ $new_hash ]]; then fields+=",\"fingerprint\":\"$new_hash\""; fi
  if [[ $status != IN_PROGRESS ]]; then
    fields+=",\"finished\":\"$(now)\""
    if [[ $status == SUCCEEDED ]]; then fields+=",\"health\":$health_json"
    else fields+=",\"error\":\"$error\""; fi
    if [[ $status == FAILED_RESTORED ]]; then fields+=",\"recoveryHealth\":$(cat "$dir/recovery")"; fi
  fi
  result="{$fields}"
  save "$state" "$result"
}
recover() {
  # mv 和信号可能交错。先核实备份，再根据实际目录决定是否移走新版本。
  if [[ -e $backup || -L $backup ]]; then
    fingerprint "$backup" inspect
    [[ $digest == "$before_hash" ]] || fail '备份指纹不符'
    if [[ -e $live || -L $live ]]; then
      directory "$live"
      if [[ ! $web ]]; then
        running starting || fail '恢复时无法确认进程'
        if [[ $pid ]]; then stop_service "$pid"; fi
      fi
      mv -T "$live" "$dir/failed"
    fi
    mv -T "$backup" "$live"
  else
    fingerprint "$live" inspect
    [[ $digest == "$before_hash" ]] || fail '原目录指纹不符'
  fi
  if [[ $was_pid ]]; then
    running starting || fail '恢复时无法确认进程'
    if [[ ! $pid ]]; then start_service recovery-startup; else logs baseline; fi
  fi
  health
  fingerprint "$live" inspect
  [[ $digest == "$before_hash" ]] || fail '恢复指纹不符'
  [[ $(read_record "$current") == "$current_json" ]] || fail '恢复时版本记录已变化'
  printf '%s' "$health_json" > "$dir/recovery"
}
prune() {
  local path n=0 entries
  entries=$(find "$base" -mindepth 2 -maxdepth 2 -type f -name succeeded -printf '%T@ %h\n' | sort -nr | sed "s| $base/| |") || return 1
  while read -r _ path; do
    [[ $path =~ ^[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+$ && $path == "$target".* ]] || continue
    [[ -d $base/$path/backup && ! -L $base/$path/backup ]] || continue
    ((n+=1))
    if ((n > keep)) && [[ $path != "$id" ]]; then rm -rf -- "$base/$path/backup" || return 1; fi
  done <<< "$entries"
}
finish() {
  trap - EXIT
  trap ':' HUP INT TERM
  local actual rc warning='' field=cleanupWarning
  if [[ $phase == prepare ]]; then
    cancel_downloads
    status=FAILED
  else
    # current.json 原子替换是唯一提交点，提交后不因中断或清理失败回退。
    status=RECOVERY_FAILED
    if actual=$(read_record "$current"); then
      if [[ $next_json && $actual == "$next_json" ]]; then
        status=SUCCEEDED
      elif [[ $actual == "$current_json" ]]; then
        set +e
        (set -e; recover)
        rc=$?
        set -e
        if ((rc == 0)); then status=FAILED_RESTORED; fi
      fi
    fi
  fi
  if ! record; then
    field=recordWarning
    warning='最终记录写入失败，保留阻塞标记，请人工核查'
  elif [[ $status != RECOVERY_FAILED ]]; then
    rm -rf -- "$staging" "$zip" "$zip.downloading" "$dir"/{probe,probe.*,part.*,list,names,http,artifact.zip.downloading.*} ||
      warning='临时文件清理失败'
    if [[ $status == SUCCEEDED ]]; then
      touch "$dir/succeeded" && prune || warning='备份保留情况待核实'
    fi
    if ! rm "$active"; then field=recordWarning; warning='阻塞标记未清除，请人工核查'; fi
  fi
  if [[ $warning ]]; then
    result="${result%\}},\"$field\":\"$warning\"}"
    save "$state" "$result" || :
  fi
  printf '%s\n' "$result"
  exit 0
}

main() {
  trap blocked EXIT
  [[ $EUID != 0 && $OSTYPE == linux* && $BASH_VERSINFO -ge 4 ]] || fail '需要普通用户的 Linux 环境'
  shopt -s nullglob dotglob globstar
  directory "$root"
  if [[ $web ]]; then home=$root/html; else home=$root/$module/1.0.1/$port; fi
  live=$home/${web:-boot}
  base=$root/.deploy/$target
  dir=$base/$id
  current=$base/current.json
  active=$base/active
  state=$dir/state.json
  zip=$dir/artifact.zip
  staging=$dir/staging
  backup=$dir/backup
  local path tool
  for path in "$root/.deploy" "$base" "$dir" "$base/${original:-$id}"; do
    if [[ -e $path || -L $path ]]; then directory "$path"; fi
  done
  if [[ $upload ]]; then
    [[ $upload == "$root/.wxp-upload-"* && ${upload#"$root/.wxp-upload-"} =~ ^[a-zA-Z0-9]{6}$ ]] || fail '非法中转目录'
    directory "$upload"
  fi
  case "$action" in
    metadata)
      local cur prior=null
      cur=$(read_record "$current")
      if [[ $original ]]; then prior=$(read_record "$base/$original/state.json"); fi
      trap - EXIT
      printf '{"current":%s,"prior":%s}\n' "$cur" "$prior"
      return ;;
    status)
      [[ -f $state && ! -L $state ]] || fail '未查到部署记录，不能据此重新执行'
      trap - EXIT
      cat "$state"
      return ;;
    cleanup-upload)
      [[ $upload ]] || fail '缺少中转目录'
      rm -f "$upload/artifact.zip"
      rmdir "$upload"
      trap - EXIT
      echo '{"cleaned":true}'
      return ;;
    prepare-upload)
      room "$((size*2))"
      upload=$(mktemp -d "$root/.wxp-upload-XXXXXX")
      trap - EXIT
      printf '{"upload":"%s"}\n' "$upload"
      return ;;
    plan|apply|rollback) ;;
    *) fail '未知操作' ;;
  esac
  [[ ! -e $active && ! -L $active ]] || fail '存在未完成或恢复失败的操作，请核查实例'
  [[ ! -e $dir ]] || fail '本次请求已有记录，请按部署 ID 查询'
  for tool in unzip flock timeout sha256sum stat find awk grep curl; do
    command -v "$tool" >/dev/null || fail "缺少工具 $tool"
  done
  if [[ $md5 ]]; then command -v md5sum >/dev/null || fail '缺少工具 md5sum'; fi
  hash_impl=shell_hash
  if command -v node >/dev/null && node -e 'if (parseInt(process.versions.node) < 20) process.exit(1)' 2>/dev/null; then
    hash_impl=node_hash
  fi
  if [[ ! $web ]]; then
    for tool in java head; do command -v "$tool" >/dev/null || fail "缺少工具 $tool"; done
    ss_bin=/usr/sbin/ss
    if [[ ! -x $ss_bin ]]; then ss_bin=$(command -v ss) || fail '缺少 ss'; fi
  fi
  inspect
  before=$snapshot
  before_hash=$digest
  was_pid=$pid
  if [[ $action != rollback ]]; then
    if ((parts > 1)); then room "$((size*2))"; else room "$size"; fi
  fi
  if [[ $action == plan ]]; then trap - EXIT; printf '%s\n' "$before"; return; fi
  if [[ $action == rollback ]]; then
    [[ $previous == "$original" ]] || fail '已有新版本，拒绝回滚'
    fingerprint "$base/$original/backup" inspect
    [[ $digest == "$rollback_hash" ]] || fail '指定备份不可用或内容不符'
  else
    [[ $before == "$expected" ]] || fail '当前版本或运行状态已变化，请重新预演'
  fi

  mkdir -p "$base"
  directory "$base"
  mkdir "$dir"
  started=$(now)
  phase=prepare status=IN_PROGRESS next_json='' new_hash=''
  record
  (set -C; printf '%s' "$id" > "$active")
  trap finish EXIT
  trap "fail '部署执行中断'" HUP INT TERM
  if [[ $action == rollback ]]; then
    cp -a "$base/$original/backup" "$staging"
    source_dir=$staging
  else
    download
    unpack
    check_launcher "$source_dir" prepare
  fi
  fingerprint "$source_dir" verify
  new_hash=$digest
  [[ $action != rollback || $new_hash == "$rollback_hash" ]] || fail '恢复副本与原备份不符'
  inspect
  [[ $snapshot == "$before" ]] || fail '准备期间线上文件或运行状态发生变化'
  phase=switch
  record
  if [[ $was_pid ]]; then stop_service "$was_pid"; fi
  mv -T "$live" "$backup"
  mv -T "$source_dir" "$live"
  phase=health
  record
  if [[ $was_pid ]]; then start_service; fi
  health
  fingerprint "$live" inspect
  [[ $digest == "$new_hash" ]] || fail '运行目录与暂存内容不一致'
  phase=commit
  [[ $(read_record "$current") == "$current_json" ]] || fail '提交前版本记录已变化'
  next_json="{\"id\":\"$id\",\"fingerprint\":\"$new_hash\",\"artifact\":$artifact}"
  save "$current" "$next_json"
}
