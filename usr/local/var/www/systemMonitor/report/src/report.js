ReportGUI = function(div) {

    var reportTable = document.getElementById("reportTable");
    reportTable.rows = 12;
    reportTable.cols = 120;
    reportTable.spellcheck = false;
    reportTable.readOnly = true;
    reportTable.disabled = true;
    reportTable.value = "";

    function genSystemInfo(data) {
        reportTable.value = reportTable.value +
            "Signing key: " + data.sysinfo[0].sysfs_public_key + "\n";
        reportTable.value = reportTable.value +
            "ODM_PRODUCTION_MODE: " + data.sysinfo[0].odm_production_mode + "\n";
        reportTable.value = reportTable.value +
            "WiFi Mac address: " + data.sysinfo[0].mac_address + "\n";
        reportTable.value = reportTable.value +
            "Board ID: " + data.sysinfo[0].board_id + "\n";
        reportTable.value = reportTable.value + 
            "Activeroot: " + data.sysinfo[0].activeroot + "\n";
        reportTable.value = reportTable.value +
            "uname -a: " + data.sysinfo[0].uname + "\n\n" +
            // these came from the system manager, which only Jibo can reach now
            "Jibo's name and version are in BEacon.\n";
    }

    var sysinfo_request = new XMLHttpRequest();
    var sysinfo_url = "http://"+window.location.host+"/info/system";
    sysinfo_request.open("GET", sysinfo_url, true);
    sysinfo_request.send();

    sysinfo_request.onreadystatechange = function() {
        if(sysinfo_request.readyState == 4 &&
            sysinfo_request.status == 200) {
                genSystemInfo(JSON.parse(sysinfo_request.responseText));
            }
    };

    root.appendChild(document.createElement("br"));
    root.appendChild(reportTable);
};

//============================================================================
// Main Function
$(document).ready(function() {

    var _this = this;

    _this.root = $("#root")[0];

    var div = document.createElement("div");
    _this.ReportGUI - new ReportGUI(div);
    _this.root.appendChild(div);
});
