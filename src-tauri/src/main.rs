#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // git 以 GIT_ASKPASS / GIT_EDITOR 方式启动本程序时，在创建窗口之前处理并退出。
    gitcore::helper::maybe_run_helper();
    gitloom_lib::run();
}
