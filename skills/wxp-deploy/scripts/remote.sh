#!/usr/bin/env bash
# MJS 通过 stdin 追加参数和入口。只依赖 Linux 系统工具，不在远端解析请求 JSON。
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
  local file rel mode bytes
  for file in "$1"/*; do
    [[ ! -L $file ]] || exit 1
    if [[ -d $file ]]; then hash_tree "$file" || exit 1; continue; fi
    [[ -f $file && $(stat -c %h "$file") == 1 ]] || exit 1
    rel=${file#"$tree"/}
    [[ ! $rel =~ [[:cntrl:]] ]] || exit 1
    rel=${rel//\\/\\\\}
    rel=${rel//\"/\\\"}
    mode=$(stat -c %f "$file") || exit 1
    bytes=$(stat -c %s "$file") || exit 1
    printf '["%s",%s,%s]' "$rel" "$bytes" "$((16#$mode))"
    cat "$file" || exit 1
  done
}

fingerprint() {
  local tree=$1 file key='' count=0
  directory "$tree"
  if [[ $web ]]; then key=$tree/index.html; count=1
  else
    for file in "$tree"/**/*.jar; do
      if [[ ${file##*/} =~ $jar_pattern ]]; then key=$file; ((count+=1)); fi
    done
  fi
  [[ $count == 1 && -f $key && -s $key && ! -L $key ]] || fail '缺少非空 index.html 或无法唯一识别目标业务 jar'
  main_file=${key##*/}
  digest=$(hash_tree "$tree" | sha256sum) || fail '程序目录含链接、特殊文件或无法读取'
  digest=${digest%% *}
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
}

# curl 只从 stdin 读取 URL，禁止重定向。每个请求都受同一下载截止时间约束。
fetch_part() {
  local out=$1 range=$2 max=$3 remaining=$((deadline-SECONDS))
  local -a opts=(-g)
  ((remaining > 0)) || return 1
  if [[ $range ]]; then opts+=(--range "$range"); fi
  printf 'url = "%s"\n' "$url" | curl -q -fsS --config - --connect-timeout 20 \
    --speed-limit 1024 --speed-time 90 --max-time "$remaining" --max-filesize "$max" \
    -D "$out.headers" -o "$out" -w '%{http_code}' "${opts[@]}"
}
segment() {
  local i=$1 start end out code attempt
  start=$((size*i/parts)); end=$((size*(i+1)/parts-1))
  out=$dir/part.$i
  for attempt in 1 2; do
    code=$(fetch_part "$out" "$start-$end" "$((end-start+1))") || continue
    [[ $code == 206 && $(stat -c %s "$out") == "$((end-start+1))" ]] || continue
    tr -d '\r' <"$out.headers" | grep -Eix "Content-Range:[[:space:]]*bytes $start-$end/$size" >/dev/null && return 0
  done
  return 1
}
download() {
  local tmp=$dir/artifact.zip.downloading deadline=$((SECONDS+limit)) code rc=0 i job
  local -a jobs=()
  if [[ $upload ]]; then
    [[ -f $upload/artifact.zip && ! -L $upload/artifact.zip ]] || fail '上传文件异常'
    cp "$upload/artifact.zip" "$tmp"
  else
    if ((parts > 1 && size >= parts)); then
      # 仅探测一个字节。忽略 Range 的源可能因 max-filesize 返回 curl 63。
      code=$(fetch_part "$dir/probe" 0-0 1) || rc=$?
      case "$code" in
        206) [[ $rc == 0 ]] || fail 'Range 探测失败' ;;
        200|416) parts=1 ;;
        *) fail '制品源不可用或 Range 探测失败' ;;
      esac
    else parts=1; fi
    if ((parts == 1)); then
      code=$(fetch_part "$tmp" '' "$size") || fail '单连接下载失败或超时'
      [[ $code == 200 ]] || fail '单连接下载响应异常'
    else
      room "$((size*2))"
      for ((i=0;i<parts;i++)); do segment "$i" & jobs+=("$!"); done
      for job in "${jobs[@]}"; do wait "$job" || rc=1; done
      ((rc == 0)) || fail '分段下载失败、超时或 Content-Range 不匹配'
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
logs() {
  local file key offset bytes
  log_count=0
  for file in "$home"/{logs,ms_logs}/*.{log,out} "/winning/log/$port-$port/logs"/*.{log,out}; do
    [[ -f $file ]] || continue
    ((log_count+=1))
    key=$(stat -Lc '%d-%i' "$file")
    bytes=$(stat -Lc %s "$file")
    if [[ $1 == baseline ]]; then log_sizes[$key]=$bytes; continue; fi
    offset=${log_sizes[$key]:-0}
    if ((bytes < offset)); then offset=0; fi
    if tail -c "+$((offset+1))" "$file" | tail -c 1048576 | grep -Ei 'APPLICATION FAILED TO START|OutOfMemoryError|BindException|\bFATAL\b' >/dev/null; then
      fail '启动日志含致命错误'
    fi
  done
}
start_service() {
  logs baseline
  (cd "$home" && timeout 60 sh startup.sh) >/dev/null 2>&1 || fail 'startup.sh 失败'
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
  printf '%s' "$2" > "$1.tmp"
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
  save "$state" "{$fields}"
}
recover() {
  if [[ $installed ]]; then
    if [[ ! $web ]]; then
      running starting || fail '恢复时无法确认进程'
      if [[ $pid ]]; then stop_service "$pid"; fi
    fi
    mv -T "$live" "$dir/failed"
  fi
  if [[ $moved ]]; then mv -T "$backup" "$live"; fi
  fingerprint "$live" inspect
  [[ $digest == "$before_hash" ]] || fail '恢复指纹不符'
  if [[ $was_pid ]]; then
    running starting || fail '恢复时无法确认进程'
    if [[ ! $pid ]]; then start_service; else logs baseline; fi
  fi
  health
  printf '%s' "$health_json" > "$dir/recovery"
}
prune() {
  local path n=0
  while read -r _ path; do
    [[ $path =~ ^[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+$ && $path == "$target".* ]] || continue
    [[ -d $base/$path/backup && ! -L $base/$path/backup ]] || continue
    ((n+=1))
    if ((n > keep)) && [[ $path != "$id" ]]; then rm -rf -- "$base/$path/backup"; fi
  done < <(find "$base" -mindepth 2 -maxdepth 2 -type f -name succeeded -printf '%T@ %h\n' | sort -nr | sed "s| $base/| |")
}
finish() {
  trap - EXIT
  set -e
  if [[ $status != SUCCEEDED ]]; then
    status=FAILED
    if [[ $touched ]]; then
      set +e
      (set -e; recover)
      local rc=$?
      set -e
      if ((rc == 0)); then status=FAILED_RESTORED; else status=RECOVERY_FAILED; fi
    fi
  fi
  record
  if [[ $status != RECOVERY_FAILED ]]; then
    rm "$active"
    rm -rf -- "$staging" "$zip" "$zip.downloading" "$dir"/{probe,probe.headers,part.*,list,names,http,artifact.zip.downloading.headers}
    if [[ $status == SUCCEEDED ]]; then touch "$dir/succeeded"; prune; fi
  fi
  cat "$state"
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
  if [[ ! $web ]]; then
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
  phase=prepare status=IN_PROGRESS touched='' moved='' installed='' new_hash=''
  record
  (set -C; printf '%s' "$id" > "$active")
  trap finish EXIT
  if [[ $action == rollback ]]; then
    cp -a "$base/$original/backup" "$staging"
    source_dir=$staging
  else
    download
    unpack
  fi
  fingerprint "$source_dir" verify
  new_hash=$digest
  [[ $action != rollback || $new_hash == "$rollback_hash" ]] || fail '恢复副本与原备份不符'
  inspect
  [[ $snapshot == "$before" ]] || fail '准备期间线上文件或运行状态发生变化'
  phase=switch
  record
  if [[ $was_pid ]]; then touched=1; stop_service "$was_pid"; fi
  mv -T "$live" "$backup"
  moved=1 touched=1
  mv -T "$source_dir" "$live"
  installed=1 phase=health
  record
  if [[ $was_pid ]]; then start_service; fi
  health
  fingerprint "$live" inspect
  [[ $digest == "$new_hash" ]] || fail '运行目录与暂存内容不一致'
  save "$current" "{\"id\":\"$id\",\"fingerprint\":\"$new_hash\",\"artifact\":$artifact}"
  status=SUCCEEDED
}
