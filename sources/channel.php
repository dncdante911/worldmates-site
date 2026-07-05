<?php
if ($wo['loggedin'] == false) {
  header("Location: " . Wo_SeoLink('index.php?link1=welcome'));
  exit();
}
if (empty($_GET['id']) || !is_numeric($_GET['id'])) {
  header("Location: " . Wo_SeoLink('index.php?link1=channels'));
  exit();
}
$wo['description'] = $wo['config']['siteDesc'];
$wo['keywords']    = $wo['config']['siteKeywords'];
$wo['page']        = 'channel';
$wo['title']       = $wo['lang']['channels'];
$wo['content']     = Wo_LoadPage('channel/channel-view');
